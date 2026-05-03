"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const options_1 = require("./src/options");
const prompts_1 = require("./src/prompts");
const review_1 = require("./src/review");
const review_comment_1 = require("./src/review-comment");
const context_1 = require("./src/context");
const octokit_1 = require("./src/octokit");
const review_2 = require("./src/review");
const checkout_1 = require("./src/checkout");
const fs_1 = require("fs");
const path_1 = require("path");
const os_1 = require("os");
/**
 * PRIX (AI PR Reviewer and Auditor)
 * Probot Service Entry Point
 */
exports.default = (app) => {
    app.log.info('PRIX Service Started');
    // SECURITY: Webhook secret verification is handled automatically by Probot
    // Probot rejects requests with invalid/missing signatures when WEBHOOK_SECRET is set
    if (!process.env.WEBHOOK_SECRET) {
        app.log.error('SECURITY WARNING: WEBHOOK_SECRET not set. Webhook verification is DISABLED.');
        app.log.error('Set WEBHOOK_SECRET environment variable to secure your webhooks.');
        // Continue anyway for development, but log stern warning
    }
    // Sanitize Private Key (handles mangled newlines from environment variables)
    if (process.env.PRIVATE_KEY) {
        process.env.PRIVATE_KEY = process.env.PRIVATE_KEY
            .replace(/\\n/g, '\n') // Fix literal \n
            .replace(/^"(.*)"$/, '$1'); // Remove surrounding quotes
    }
    // Helper to initialize options from environment variables
    const getOptions = () => {
        return new options_1.Options(true, // Hardcoded DEBUG to true
        process.env.DISABLE_REVIEW === 'true', process.env.DISABLE_RELEASE_NOTES === 'true', process.env.MAX_FILES || '0', process.env.REVIEW_SIMPLE_CHANGES === 'true', process.env.REVIEW_COMMENT_LGTM === 'true', process.env.PATH_FILTERS ? process.env.PATH_FILTERS.split(',') : null, process.env.SYSTEM_MESSAGE || '', 'groq/compound', // Hardcoded LIGHT_MODEL
        'llama-3.3-70b-versatile', // Hardcoded HEAVY_MODEL
        process.env.MODEL_TEMPERATURE || '0.0', process.env.RETRIES || '3', process.env.TIMEOUT_MS || '120000', 
        // Bug #4 Fix: concurrency of 1 ensures TokenThrottler works correctly.
        process.env.CONCURRENCY_LIMIT || '1', process.env.GITHUB_CONCURRENCY_LIMIT || '3', 'https://api.groq.com/openai/v1', // Hardcoded API_BASE_URL
        process.env.LANGUAGE || 'en-US', true, // Hardcoded for autonomous fix PRs
        process.env.ENABLE_AUTO_PR === 'true' // SECURITY: explicit opt-in required
        );
    };
    // 1. Event Listeners for PR Audit
    app.on([
        'pull_request.opened',
        'pull_request.synchronize',
        'pull_request.reopened'
    ], async (context) => {
        const { payload } = context;
        app.log.info(`Received ${context.name}.${payload.action} for PR #${payload.pull_request.number}`);
        try {
            const options = getOptions();
            const prompts = new prompts_1.Prompts();
            // Create a unique temporary directory for this audit
            const tempDir = (0, path_1.join)((0, os_1.tmpdir)(), `prix_audit_${payload.pull_request.id}_${Date.now()}`);
            // Create a safe, isolated execution context
            await context_1.als.run({
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo(),
                workingDir: tempDir
            }, async () => {
                try {
                    // Clone the repo locally so Git commands work
                    await (0, checkout_1.checkoutRepo)(tempDir);
                    // Initialize shims
                    (0, octokit_1.setOctokit)(context.octokit);
                    // Trigger the main PRIX Audit
                    await (0, review_1.run)(context, options, prompts);
                }
                finally {
                    // Cleanup temp directory
                    try {
                        (0, fs_1.rmSync)(tempDir, { recursive: true, force: true });
                    }
                    catch (cleanupErr) {
                        app.log.error(`Failed to cleanup ${tempDir}: ${cleanupErr}`);
                    }
                }
            });
            app.log.info(`Successfully processed audit for PR #${payload.pull_request.number}`);
        }
        catch (err) {
            app.log.error(`Failed to process audit for PR #${payload.pull_request.number}: ${err.message}`);
            // Log specific reason without crashing as per requirements
        }
    });
    // 3. Event Listeners for PR Outcome Tracking (Learning Loop)
    app.on('pull_request.closed', async (context) => {
        const { payload } = context;
        const pr = payload.pull_request;
        // Only track PRs that were created by the bot (auto-remedy PRs)
        const isBotPR = pr.user?.login === 'github-actions[bot]' ||
            pr.user?.type === 'Bot' ||
            pr.title.includes('[AI-REMEDY]');
        if (!isBotPR)
            return;
        try {
            await context_1.als.run({
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo()
            }, async () => {
                (0, octokit_1.setOctokit)(context.octokit);
                if (pr.merged) {
                    (0, review_2.recordPROutcome)('accepted');
                    app.log.info(`📊 Learning: Bot PR #${pr.number} was merged (accepted)`);
                }
                else {
                    (0, review_2.recordPROutcome)('rejected');
                    app.log.info(`📊 Learning: Bot PR #${pr.number} was closed without merge (rejected)`);
                }
            });
        }
        catch (err) {
            app.log.error(`Failed to record PR outcome: ${err.message}`);
        }
    });
    app.on('pull_request.edited', async (context) => {
        const { payload } = context;
        const pr = payload.pull_request;
        // Only track PRs that were created by the bot
        const isBotPR = pr.user?.login === 'github-actions[bot]' ||
            pr.user?.type === 'Bot' ||
            pr.title.includes('[AI-REMEDY]');
        if (!isBotPR)
            return;
        try {
            await context_1.als.run({
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo()
            }, async () => {
                (0, octokit_1.setOctokit)(context.octokit);
                (0, review_2.recordPROutcome)('modified');
                app.log.info(`📊 Learning: Bot PR #${pr.number} was edited by user (modified)`);
            });
        }
        catch (err) {
            app.log.error(`Failed to record PR modification: ${err.message}`);
        }
    });
    // 4. Event Listener for "Chat with Bot" (Reply to comments)
    app.on('pull_request_review_comment.created', async (context) => {
        const { payload } = context;
        // Safety check: ensure it's not the bot replying to itself is handled inside runChat/handleReviewComment
        app.log.info(`Received ${context.name}.${payload.action} for comment ${payload.comment.id}`);
        try {
            const options = getOptions();
            const prompts = new prompts_1.Prompts();
            // Create a safe, isolated execution context for this event
            await context_1.als.run({
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo()
            }, async () => {
                // Initialize shims for legacy compatibility
                (0, octokit_1.setOctokit)(context.octokit);
                // Trigger the "Chat with Bot" logic
                await (0, review_comment_1.run)(context, options, prompts);
            });
            app.log.info(`Successfully processed chat reply for comment ${payload.comment.id}`);
        }
        catch (err) {
            app.log.error(`Failed to process chat reply for comment ${payload.comment.id}: ${err.message}`);
        }
    });
};
//# sourceMappingURL=index.js.map