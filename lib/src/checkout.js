"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.checkoutRepo = void 0;
const utils_1 = require("./utils");
const fs_1 = require("fs");
const context_1 = require("./context");
/**
 * Retry a function with exponential backoff
 */
const retryWithBackoff = async (fn, maxRetries = 3, baseDelay = 1000) => {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        }
        catch (error) {
            if (attempt === maxRetries) {
                throw error;
            }
            const delay = baseDelay * Math.pow(2, attempt - 1);
            console.log(`Git operation failed (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
    throw new Error('Max retries exceeded');
};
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
    const cloneResult = await retryWithBackoff(async () => {
        const result = (0, utils_1.prixSpawn)('git', ['clone', '--quiet', '--depth=1', '--no-checkout', cloneUrl, '.'], { cwd: tempDir });
        if (result.status !== 0) {
            throw new Error(`Git clone failed: ${result.stderr}`);
        }
        return result;
    }, 3, 2000); // 3 retries, 2s base delay
    // Fetch specific commit we need
    const fetchResult = await retryWithBackoff(async () => {
        const result = (0, utils_1.prixSpawn)('git', ['fetch', '--depth=1', 'origin', headSha], { cwd: tempDir });
        if (result.status !== 0) {
            throw new Error(`Git fetch failed: ${result.stderr}`);
        }
        return result;
    }, 2, 1000); // 2 retries, 1s base delay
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