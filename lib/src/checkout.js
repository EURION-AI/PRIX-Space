"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.checkoutRepo = void 0;
const utils_1 = require("./utils");
const fs_1 = require("fs");
const context_1 = require("./context");
/**
 * Clones the repository into a temporary directory for analysis.
 * Required because some auditing logic uses 'git grep' or 'git commit'.
 */
const checkoutRepo = async (tempDir) => {
    const ctx = (0, context_1.getCurrentContext)();
    if (!ctx)
        throw new Error('No context available for checkout');
    const { owner, repo } = ctx.repo;
    const installationId = ctx.probotContext.payload.installation?.id;
    if (!installationId) {
        throw new Error('Installation ID missing from payload. Ensure the app is correctly installed on the repository.');
    }
    // We need an installation token for cloning
    // Probot context provides this through 'context.octokit' if needed,
    // but it's easier to use the authenticated URL if possible.
    // Standard App cloning URL: https://x-access-token:<token>@github.com/owner/repo.git
    const tokenResp = await ctx.probotContext.octokit.apps.createInstallationAccessToken({
        installation_id: installationId
    });
    const token = tokenResp.data.token;
    const cloneUrl = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;
    const headBranch = ctx.probotContext.payload.pull_request.head.ref;
    const headSha = ctx.probotContext.payload.pull_request.head.sha;
    if ((0, fs_1.existsSync)(tempDir)) {
        (0, fs_1.rmSync)(tempDir, { recursive: true, force: true });
    }
    (0, fs_1.mkdirSync)(tempDir, { recursive: true });
    // SECURITY: Never log cloneUrl as it contains the installation token
    console.log(`Cloning ${owner}/${repo} (shallow)...`);
    // SAFETY: Use prixSpawn with argument array to prevent shell injection
    // SECURITY: use --quiet to prevent token leakage in output
    // PERFORMANCE: --depth=1 for shallow clone (much faster)
    const cloneResult = (0, utils_1.prixSpawn)('git', ['clone', '--quiet', '--depth=1', '--no-checkout', cloneUrl, '.'], { cwd: tempDir });
    if (cloneResult.status !== 0) {
        throw new Error(`Git clone failed: ${cloneResult.stderr}`);
    }
    // Fetch the specific commit we need
    const fetchResult = (0, utils_1.prixSpawn)('git', ['fetch', '--depth=1', 'origin', headSha], { cwd: tempDir });
    if (fetchResult.status !== 0) {
        throw new Error(`Git fetch failed: ${fetchResult.stderr}`);
    }
    const checkoutResult = (0, utils_1.prixSpawn)('git', ['checkout', headSha], { cwd: tempDir });
    if (checkoutResult.status !== 0) {
        throw new Error(`Git checkout failed: ${checkoutResult.stderr}`);
    }
    // Configure git user for Remedy PRs
    (0, utils_1.prixSpawn)('git', ['config', 'user.name', 'PRIX AI Auditor'], { cwd: tempDir });
    (0, utils_1.prixSpawn)('git', ['config', 'user.email', 'bot@prix.ai'], { cwd: tempDir });
    return tempDir;
};
exports.checkoutRepo = checkoutRepo;
//# sourceMappingURL=checkout.js.map