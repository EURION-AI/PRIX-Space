"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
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
const sentry_1 = require("./src/monitoring/sentry");
const events_1 = require("./src/analytics/events");
const eligibility_1 = require("./src/eligibility");
const mount_1 = require("./src/mount");
const issue_planner_1 = require("./src/issue-planner");
const bot_1 = require("./src/bot");
const options_2 = require("./src/options");
const auto_fix_quota_1 = require("./src/auto-fix-quota");
const command_parser_1 = require("./src/command-parser");
// Process locking to prevent duplicate plan generation
const activeIssuePlans = new Map();
function getPRContext(context) {
    const payload = context.payload || {};
    const repo = context.repo();
    const eventType = context.name || 'unknown';
    // Try to extract from pull_request event
    if (payload.pull_request?.number) {
        return {
            owner: repo.owner,
            repo: repo.repo,
            prNumber: payload.pull_request.number,
            issueNumber: payload.pull_request.number,
            isValid: true,
            eventType,
            hasPullRequestObject: true
        };
    }
    // Try to extract from issue_comment event (comment on PR)
    if (payload.issue?.pull_request && payload.issue.number) {
        return {
            owner: repo.owner,
            repo: repo.repo,
            prNumber: payload.issue.number,
            issueNumber: payload.issue.number,
            isValid: true,
            eventType,
            hasPullRequestObject: true
        };
    }
    // No PR context found
    return {
        owner: repo.owner,
        repo: repo.repo,
        prNumber: null,
        issueNumber: payload.issue?.number || null,
        isValid: false,
        eventType,
        hasPullRequestObject: !!payload.issue?.pull_request
    };
}
/**
 * PRIX (AI PR Reviewer and Auditor)
 * Probot Service Entry Point
 */
exports.default = (app, { getRouter }) => {
    // 0. GitHub App Configuration Validation
    console.log('[GITHUB APP CONFIG] Validating configuration...');
    console.log('[GITHUB APP CONFIG] Required webhook subscriptions:');
    console.log('  - issue_comment.created (for !prix commands on Issues/PRs)');
    console.log('  - pull_request (for PR reviews)');
    console.log('  - pull_request_review (for PR review comments)');
    console.log('  - issues (for issue events)');
    console.log('[GITHUB APP CONFIG] Required repository permissions:');
    console.log('  - Issues: Read & Write');
    console.log('  - Pull Requests: Read & Write');
    console.log('  - Contents: Read');
    console.log('  - Metadata: Read');
    console.log('[GITHUB APP CONFIG] Configuration validation complete');
    console.log('');
    // DEBUG: Log ALL incoming webhooks
    app.onAny(async (context) => {
        const payload = context.payload;
        console.log('[WEBHOOK RECEIVED]', {
            event: context.name,
            action: payload?.action,
            repo: payload?.repository?.full_name,
            timestamp: new Date().toISOString()
        });
    });
    // 1. Custom HTTP Routes (Mount API)
    if (getRouter) {
        const router = getRouter('/api');
        // Middleware for parsing JSON bodies
        router.use((0, express_1.json)());
        // CORS configuration
        router.use((req, res, next) => {
            const origin = req.headers.origin;
            const allowedOrigins = ['https://www.prixai.xyz', 'http://localhost:3000'];
            if (origin && allowedOrigins.includes(origin)) {
                res.setHeader('Access-Control-Allow-Origin', origin);
            }
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
            if (req.method === 'OPTIONS') {
                res.sendStatus(200);
                return;
            }
            next();
        });
        // Mount Endpoint
        router.post('/github/mount', async (req, res) => {
            try {
                const result = await (0, mount_1.handleMount)(req.body);
                res.status(result.success ? 200 : 400).json(result);
            }
            catch (err) {
                app.log.error(`API Error: ${err.message}`);
                res.status(500).json({ success: false, error: 'Internal Server Error' });
            }
        });
    }
    // Initialize error monitoring
    (0, sentry_1.initSentry)();
    app.log.info('PRIX Service Started');
    (0, events_1.trackEvent)('SERVICE_STARTED', { version: process.env.npm_package_version });
    // SECURITY: Webhook secret verification is handled automatically by Probot
    // Probot rejects requests with invalid/missing signatures when WEBHOOK_SECRET is set
    if (!process.env.WEBHOOK_SECRET) {
        app.log.error('SECURITY WARNING: WEBHOOK_SECRET not set. Webhook verification is DISABLED.');
        app.log.error('Set WEBHOOK_SECRET environment variable to secure your webhooks.');
        // Continue anyway for development, but log stern warning
    }
    // Sanitize Private Key (handles mangled newlines from environment variables)
    if (process.env.PRIVATE_KEY) {
        process.env.PRIVATE_KEY = process.env.PRIVATE_KEY.replace(/\\n/g, '\n') // Fix literal \n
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
        const prNumber = payload.pull_request.number;
        const repo = context.repo();
        app.log.info(`Received ${context.name}.${payload.action} for PR #${prNumber}`);
        (0, events_1.trackEvent)('PR_REVIEW_STARTED', {
            prNumber,
            repo: `${repo.owner}/${repo.repo}`,
            action: payload.action
        });
        // --- ELIGIBILITY GATE ---
        try {
            const githubId = payload.repository.owner.id;
            const repoFullName = payload.repository.full_name;
            const isPrivate = payload.repository.private;
            const eligibility = await (0, eligibility_1.verifyEligibility)(githubId, repoFullName, isPrivate);
            if (!eligibility.eligible) {
                app.log.info(`Skipping audit for ${repoFullName}: ${eligibility.reason}`);
                (0, events_1.trackEvent)('AUDIT_SKIPPED', {
                    repo: repoFullName,
                    reason: eligibility.reason,
                    plan: eligibility.plan,
                    prsUsed: eligibility.prsUsed
                });
                return; // Silent skip
            }
            app.log.info(`Eligibility verified for ${repoFullName} (Plan: ${eligibility.plan})`);
        }
        catch (eligibilityErr) {
            app.log.error(`Error during eligibility check: ${eligibilityErr.message}`);
            // Fallback: If DB is down, we might want to fail-open or fail-closed.
            // Failing-closed (return) is safer for business logic.
            return;
        }
        // --- END ELIGIBILITY GATE ---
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
                    (0, events_1.trackEvent)('PR_REVIEW_COMPLETED', {
                        prNumber,
                        repo: `${repo.owner}/${repo.repo}`
                    });
                    // Log audit completion to Supabase
                    try {
                        const githubId = payload.repository.owner.id;
                        const repoFullName = payload.repository.full_name;
                        await (0, eligibility_1.logAuditCompletion)(githubId, repoFullName, prNumber);
                        app.log.info(`Successfully logged audit completion for ${repoFullName} PR #${prNumber}`);
                    }
                    catch (logErr) {
                        app.log.error(`Failed to log audit completion: ${logErr.message}`);
                        // Don't throw here, the audit itself was successful
                    }
                }
                catch (auditErr) {
                    sentry_1.Sentry?.captureException?.(auditErr, {
                        extra: { prNumber, repo, tempDir }
                    });
                    (0, events_1.trackError)(auditErr, { prNumber, repo, flow: 'audit' });
                    throw auditErr;
                }
                finally {
                    // Cleanup temp directory
                    try {
                        (0, fs_1.rmSync)(tempDir, { recursive: true, force: true });
                    }
                    catch (cleanupErr) {
                        app.log.error(`Failed to cleanup ${tempDir}: ${cleanupErr.message}`);
                        console.error('Cleanup failed', {
                            tempDir,
                            error: cleanupErr.message
                        });
                    }
                }
            });
            app.log.info(`Successfully processed audit for PR #${prNumber}`);
        }
        catch (err) {
            sentry_1.Sentry?.captureException?.(err, { extra: { prNumber, repo } });
            (0, events_1.trackError)(err, { prNumber, repo, flow: 'pr_review' });
            const errorMessage = err.message || 'Unknown error';
            app.log.error(`PR audit failed — PR #${prNumber}: ${errorMessage}`);
            console.error('PR_REVIEW_FAILED', {
                prNumber,
                repo,
                error: errorMessage
            });
            // Log specific reason without crashing as per requirements
        }
    });
    // 3. Event Listeners for PR Outcome Tracking (Learning Loop)
    app.on('pull_request.closed', async (context) => {
        const { payload } = context;
        const pr = payload.pull_request;
        const repo = context.repo();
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
                    (0, events_1.trackEvent)('AUTO_PR_ACCEPTED', {
                        prNumber: pr.number,
                        repo: `${repo.owner}/${repo.repo}`
                    });
                    app.log.info(`📊 Learning: Bot PR #${pr.number} was merged (accepted)`);
                }
                else {
                    (0, review_2.recordPROutcome)('rejected');
                    (0, events_1.trackEvent)('AUTO_PR_REJECTED', {
                        prNumber: pr.number,
                        repo: `${repo.owner}/${repo.repo}`
                    });
                    app.log.info(`📊 Learning: Bot PR #${pr.number} was closed without merge (rejected)`);
                }
            });
        }
        catch (err) {
            sentry_1.Sentry?.captureException?.(err, { extra: { prNumber: pr.number, repo } });
            (0, events_1.trackError)(err, { prNumber: pr.number, repo, flow: 'pr_outcome' });
            app.log.error(`Failed to record PR outcome — PR #${pr.number}: ${err.message}`);
        }
    });
    app.on('pull_request.edited', async (context) => {
        const { payload } = context;
        const pr = payload.pull_request;
        const repo = context.repo();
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
                (0, events_1.trackEvent)('AUTO_PR_MODIFIED', {
                    prNumber: pr.number,
                    repo: `${repo.owner}/${repo.repo}`
                });
                app.log.info(`📊 Learning: Bot PR #${pr.number} was edited by user (modified)`);
            });
        }
        catch (err) {
            sentry_1.Sentry?.captureException?.(err, { extra: { prNumber: pr.number, repo } });
            (0, events_1.trackError)(err, { prNumber: pr.number, repo, flow: 'pr_modified' });
            app.log.error(`Failed to record PR modification — PR #${pr.number}: ${err.message}`);
        }
    });
    // 4. Event Listener for "Chat with Bot" (Reply to comments) and Fix commands
    app.on('pull_request_review_comment.created', async (context) => {
        const { payload } = context;
        const commentId = payload.comment.id;
        const prNumber = payload.pull_request?.number;
        const repo = context.repo();
        const commentBody = payload.comment.body || '';
        const commenter = payload.comment.user?.login;
        const repoFullName = `${repo.owner}/${repo.repo}`;
        // DEBUG: Log all review comment events
        console.log('[PR REVIEW COMMENT RECEIVED]', {
            repo: repoFullName,
            prNumber,
            commentId,
            commenter,
            body: commentBody,
            timestamp: new Date().toISOString()
        });
        // SAFETY: Ignore bot comments
        if ((0, command_parser_1.isBotComment)(commenter)) {
            console.log('[PR REVIEW COMMAND] Ignoring bot comment', { commenter });
            return;
        }
        // Parse command
        const parsed = (0, command_parser_1.parsePrixCommand)(commentBody);
        console.log('[PR REVIEW COMMAND] Parsed command', {
            isPrixCommand: parsed.isPrixCommand,
            command: parsed.command,
            args: parsed.args
        });
        // Handle !prix fix command
        if (parsed.isPrixCommand && parsed.command === 'fix') {
            console.log('[PR REVIEW COMMAND] Processing fix command');
            // Post acknowledgment
            await context.octokit.rest.pulls.createReplyForReviewComment({
                owner: repo.owner,
                repo: repo.repo,
                pull_number: prNumber,
                comment_id: commentId,
                body: '🤖 **Prix AI Fix**\n\nGenerating fix for this issue...'
            });
            // TODO: Implement actual fix generation for review comments
            console.log('[PR REVIEW FIX] Fix generation would run here');
            return;
        }
        // Original chat reply logic for non-command comments
        app.log.info(`Received ${context.name}.${payload.action} for comment ${commentId}`);
        (0, events_1.trackEvent)('CHAT_REPLY_STARTED', {
            commentId,
            prNumber,
            repo: repoFullName
        });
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
                (0, events_1.trackEvent)('CHAT_REPLY_COMPLETED', {
                    commentId,
                    prNumber,
                    repo: repoFullName
                });
            });
            app.log.info(`Successfully processed chat reply for comment ${commentId}`);
        }
        catch (err) {
            sentry_1.Sentry?.captureException?.(err, { extra: { commentId, prNumber, repo } });
            (0, events_1.trackError)(err, { commentId, prNumber, repo, flow: 'chat_reply' });
            app.log.error(`Chat reply failed — comment ${commentId}: ${err.message}`);
            console.error('CHAT_REPLY_FAILED', {
                commentId,
                prNumber,
                repo,
                error: err.message
            });
        }
    });
    // 5. Unified Issue Comment Command Handler
    app.on('issue_comment', async (context) => {
        const { payload } = context;
        const commentBody = payload.comment.body || '';
        const repo = context.repo();
        const issueNumber = payload.issue?.number;
        const commenter = payload.comment.user?.login;
        const repoFullName = `${repo.owner}/${repo.repo}`;
        const action = payload.action;
        // DEBUG LOGGING: Log all issue comment events
        console.log('[ISSUE COMMENT EVENT RECEIVED]', {
            action,
            repo: repoFullName,
            issueNumber,
            commenter,
            body: commentBody,
            isPR: !!payload.issue?.pull_request,
            timestamp: new Date().toISOString()
        });
        // Only process created comments
        if (action !== 'created') {
            console.log('[ISSUE COMMENT] Ignoring non-created action', { action });
            return;
        }
        // SAFETY: Ignore bot comments to prevent loops
        if ((0, command_parser_1.isBotComment)(commenter)) {
            console.log('[ISSUE COMMAND] Ignoring bot comment', { commenter });
            return;
        }
        // PR vs ISSUE detection
        const isPR = !!payload.issue?.pull_request;
        console.log('[ISSUE COMMAND] PR vs Issue detection', {
            repo: repoFullName,
            issueNumber,
            isPR,
            type: isPR ? 'Pull Request' : 'Issue'
        });
        // Parse command
        const parsed = (0, command_parser_1.parsePrixCommand)(commentBody);
        console.log('[ISSUE COMMAND] Parsed command', {
            isPrixCommand: parsed.isPrixCommand,
            command: parsed.command,
            args: parsed.args,
            rawCommand: parsed.rawCommand
        });
        if (!parsed.isPrixCommand) {
            return;
        }
        // Handle different commands
        switch (parsed.command) {
            case 'plan':
                await handlePlanCommand(context, parsed, isPR, repoFullName, issueNumber, getOptions);
                break;
            case 'fix':
                await handleFixCommand(context, parsed, isPR, repoFullName, issueNumber, commenter, getOptions);
                break;
            case 'help':
                await handleHelpCommand(context, isPR, repoFullName, issueNumber);
                break;
            default:
                console.log('[ISSUE COMMAND] Unknown command', { command: parsed.command });
        }
    });
    /**
     * Handle !prix plan command
     * FIXED: Webhook responds immediately, plan generation runs async
     */
    async function handlePlanCommand(context, parsed, isPR, repoFullName, issueNumber, getOptionsFn) {
        const repo = context.repo();
        const { payload } = context;
        console.log('[ISSUE COMMAND] Processing plan command', {
            repo: repoFullName,
            issueNumber,
            isPR
        });
        // For now, only allow plan on issues (not PRs)
        if (isPR) {
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: '⚠️ Issue planning is currently only available on GitHub Issues, not Pull Requests.'
            });
            return;
        }
        // Process locking: Check if plan is already being generated for this issue
        const lockKey = `${repoFullName}#${issueNumber}`;
        if (!activeIssuePlans.has(repoFullName)) {
            activeIssuePlans.set(repoFullName, new Set());
        }
        const repoLocks = activeIssuePlans.get(repoFullName);
        if (repoLocks.has(lockKey)) {
            console.log('[ISSUE COMMAND] Plan already being generated, skipping duplicate', {
                repo: repoFullName,
                issueNumber
            });
            return;
        }
        repoLocks.add(lockKey);
        (0, events_1.trackEvent)('ISSUE_PLAN_STARTED', {
            issueNumber,
            repo: repoFullName,
            command: parsed.rawCommand
        });
        // Create placeholder comment immediately
        let placeholderCommentId = null;
        try {
            const placeholderComment = await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: '🧠 Prix is generating an implementation plan... This may take a moment.'
            });
            placeholderCommentId = placeholderComment.data.id;
            console.log('[ISSUE COMMAND] Placeholder comment created', {
                commentId: placeholderCommentId
            });
        }
        catch (err) {
            console.error('[ISSUE COMMAND] Failed to create placeholder comment', {
                repo: repoFullName,
                issueNumber,
                error: err.message
            });
            repoLocks.delete(lockKey);
            return;
        }
        // CRITICAL: Respond to webhook immediately, run plan generation async
        setTimeout(async () => {
            try {
                await processPlanGeneration(context, repo, repoFullName, issueNumber, payload, placeholderCommentId, getOptionsFn);
            }
            catch (err) {
                console.error('[ISSUE COMMAND] Async plan generation failed', {
                    repo: repoFullName,
                    issueNumber,
                    error: err.message,
                    stack: err.stack
                });
                sentry_1.Sentry?.captureException?.(err, { extra: { issueNumber, repo: repoFullName } });
                (0, events_1.trackError)(err, { issueNumber, repo: repoFullName, flow: 'issue_plan_async' });
            }
            finally {
                // Release lock
                repoLocks.delete(lockKey);
            }
        }, 0);
        // Webhook responds immediately
        console.log('[ISSUE COMMAND] Webhook acknowledged, plan generation running async');
    }
    /**
     * Process plan generation asynchronously
     */
    async function processPlanGeneration(context, repo, repoFullName, issueNumber, payload, placeholderCommentId, getOptionsFn) {
        const tier = 'pro';
        console.log('[ISSUE PLAN] Starting async plan generation', {
            repo: repoFullName,
            issueNumber
        });
        try {
            await context_1.als.run({
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo()
            }, async () => {
                (0, octokit_1.setOctokit)(context.octokit);
                // Initialize bot for LLM calls
                const options = getOptionsFn();
                const aiOptions = new options_2.AIOptions(options.lightModel, options.lightTokenLimits);
                const bot = new bot_1.Bot(options, aiOptions);
                // Generate plan
                const { plan, metrics } = await (0, issue_planner_1.generatePlan)({
                    tier,
                    owner: repo.owner,
                    repo: repo.repo,
                    ref: context.payload.repository.default_branch,
                    issueNumber,
                    issueTitle: payload.issue.title,
                    issueBody: payload.issue.body || ''
                }, bot);
                // Format plan as comment
                let planComment = (0, issue_planner_1.formatPlanAsComment)(plan);
                // Comment length protection
                if (planComment.length > 60000) {
                    console.warn('[ISSUE PLAN] Plan too long, truncating', {
                        originalLength: planComment.length
                    });
                    planComment = planComment.substring(0, 59000) + '\n\n... (truncated for length)';
                }
                // Update placeholder comment with final plan
                if (placeholderCommentId) {
                    try {
                        // Verify comment exists before editing
                        try {
                            await context.octokit.issues.getComment({
                                owner: repo.owner,
                                repo: repo.repo,
                                comment_id: placeholderCommentId
                            });
                        }
                        catch {
                            console.warn('[ISSUE PLAN] Placeholder comment not found, creating new comment');
                            throw new Error('Placeholder comment not found');
                        }
                        await context.octokit.issues.updateComment({
                            owner: repo.owner,
                            repo: repo.repo,
                            comment_id: placeholderCommentId,
                            body: planComment
                        });
                        console.log('[ISSUE PLAN] Placeholder comment updated with final plan', {
                            commentId: placeholderCommentId,
                            planLength: planComment.length
                        });
                        (0, events_1.trackEvent)('ISSUE_PLAN_DELIVERED', {
                            issueNumber,
                            repo: repoFullName,
                            tier,
                            commentId: placeholderCommentId,
                            planLength: planComment.length
                        });
                        // Final delivery logging
                        console.log('PLAN_COMMENT_DELIVERED', {
                            repo: repoFullName,
                            issueNumber,
                            commentId: placeholderCommentId
                        });
                    }
                    catch (editErr) {
                        console.error('[ISSUE PLAN] Failed to update placeholder comment', {
                            commentId: placeholderCommentId,
                            error: editErr.message
                        });
                        // Fallback: Create new comment
                        try {
                            const newComment = await context.octokit.issues.createComment({
                                owner: repo.owner,
                                repo: repo.repo,
                                issue_number: issueNumber,
                                body: planComment
                            });
                            console.log('[ISSUE PLAN] Fallback: Created new comment', {
                                commentId: newComment.data.id
                            });
                            (0, events_1.trackEvent)('ISSUE_PLAN_DELIVERED_FALLBACK', {
                                issueNumber,
                                repo: repoFullName,
                                commentId: newComment.data.id
                            });
                            console.log('PLAN_COMMENT_DELIVERED', {
                                repo: repoFullName,
                                issueNumber,
                                commentId: newComment.data.id,
                                fallback: true
                            });
                        }
                        catch (fallbackErr) {
                            console.error('[ISSUE PLAN] Fallback comment creation also failed', {
                                error: fallbackErr.message
                            });
                            throw fallbackErr;
                        }
                    }
                }
                // Log metrics
                console.log('[ISSUE PLAN] Plan generated successfully', {
                    issueNumber,
                    repo: repoFullName,
                    filesRetrieved: metrics.filesRetrieved,
                    tokenEstimate: metrics.tokenEstimate,
                    executionDuration: metrics.executionDuration
                });
                (0, events_1.trackEvent)('ISSUE_PLAN_COMPLETED', {
                    issueNumber,
                    repo: repoFullName,
                    tier,
                    filesRetrieved: metrics.filesRetrieved,
                    tokenEstimate: metrics.tokenEstimate,
                    executionDuration: metrics.executionDuration
                });
            });
        }
        catch (err) {
            // Update placeholder with error
            if (placeholderCommentId) {
                try {
                    await context.octokit.issues.updateComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        comment_id: placeholderCommentId,
                        body: `❌ Failed to generate implementation plan: ${err.message}`
                    });
                }
                catch (updateErr) {
                    console.error('[ISSUE PLAN] Failed to update placeholder with error', {
                        error: updateErr.message
                    });
                }
            }
            console.error('[ISSUE PLAN] Plan generation failed', {
                repo: repoFullName,
                issueNumber,
                error: err.message,
                stack: err.stack
            });
            throw err;
        }
    }
    /**
     * Handle !prix fix command
     * FIXED: Uses PR context helper to support both pull_request and issue_comment events
     */
    async function handleFixCommand(context, parsed, isPR, repoFullName, issueNumber, commenter, getOptionsFn) {
        const repo = context.repo();
        const { payload } = context;
        // Use PR context helper for safe access
        const prContext = getPRContext(context);
        // Debug logging for fix pipeline context
        console.log('FIX_PIPELINE_CONTEXT', {
            event: prContext.eventType,
            issueNumber: prContext.issueNumber,
            prNumber: prContext.prNumber,
            hasPullRequestObject: prContext.hasPullRequestObject,
            isValid: prContext.isValid
        });
        console.log('[ISSUE COMMAND] Processing fix command', {
            repo: repoFullName,
            issueNumber,
            isPR,
            commenter
        });
        // Validate PR context
        if (!prContext.isValid || prContext.prNumber === null) {
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: '❌ Unable to determine pull request context for automated fixes.'
            });
            console.error('[ISSUE COMMAND] Invalid PR context for fix command', {
                repo: repoFullName,
                issueNumber,
                prContext
            });
            return;
        }
        // Only allow fix on PRs
        if (!isPR) {
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: '⚠️ Automated fixes are only available on Pull Requests, not Issues.'
            });
            return;
        }
        (0, events_1.trackEvent)('AUTO_FIX_STARTED', {
            issueNumber: prContext.issueNumber,
            repo: repoFullName,
            commenter
        });
        try {
            // Authorization check: only PR author, repo owner, or collaborators
            const prAuthor = payload.issue?.user?.login || payload.pull_request?.user?.login;
            const repoOwner = payload.repository?.owner?.login;
            console.log('[ISSUE COMMAND] Authorization check', {
                commenter,
                prAuthor,
                repoOwner
            });
            if (commenter !== prAuthor && commenter !== repoOwner) {
                // Check if commenter is a collaborator
                try {
                    const { data: permission } = await context.octokit.repos.getCollaboratorPermissionLevel({
                        owner: repo.owner,
                        repo: repo.repo,
                        username: commenter
                    });
                    const isAdminOrMaintainer = ['admin', 'maintain', 'write'].includes(permission.permission);
                    if (!isAdminOrMaintainer) {
                        await context.octokit.issues.createComment({
                            owner: repo.owner,
                            repo: repo.repo,
                            issue_number: issueNumber,
                            body: '❌ You do not have permission to trigger automated fixes for this pull request.'
                        });
                        console.log('[ISSUE COMMAND] Unauthorized fix attempt', { commenter });
                        return;
                    }
                }
                catch (permErr) {
                    // If we can't check permissions, deny
                    await context.octokit.issues.createComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        issue_number: issueNumber,
                        body: '❌ You do not have permission to trigger automated fixes for this pull request.'
                    });
                    console.log('[ISSUE COMMAND] Unauthorized fix attempt (permission check failed)', { commenter });
                    return;
                }
            }
            // Determine tier (default to base for now)
            const tier = 'base';
            // Check quota
            if (!(0, auto_fix_quota_1.hasAutoFixQuota)(repoFullName, tier)) {
                const quota = (0, auto_fix_quota_1.getAutoFixQuota)(repoFullName, tier);
                const upgradeMessage = (0, auto_fix_quota_1.getUpgradeMessage)(tier);
                await context.octokit.issues.createComment({
                    owner: repo.owner,
                    repo: repo.repo,
                    issue_number: issueNumber,
                    body: upgradeMessage
                });
                console.log('[ISSUE COMMAND] Auto-fix quota exceeded', {
                    repo: repoFullName,
                    tier,
                    used: quota.used,
                    limit: quota.limit
                });
                (0, events_1.trackEvent)('AUTO_FIX_QUOTA_EXCEEDED', {
                    repo: repoFullName,
                    tier,
                    used: quota.used,
                    limit: quota.limit
                });
                return;
            }
            // Create a safe, isolated execution context
            await context_1.als.run({
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo()
            }, async () => {
                (0, octokit_1.setOctokit)(context.octokit);
                // Post loading comment
                const loadingComment = await context.octokit.issues.createComment({
                    owner: repo.owner,
                    repo: repo.repo,
                    issue_number: issueNumber,
                    body: '🔄 Generating automated fixes... This may take a moment.'
                });
                try {
                    // Increment quota
                    const quotaResult = (0, auto_fix_quota_1.incrementAutoFixUsage)(repoFullName, tier);
                    if (!quotaResult.success) {
                        const upgradeMessage = (0, auto_fix_quota_1.getUpgradeMessage)(tier);
                        await context.octokit.issues.updateComment({
                            owner: repo.owner,
                            repo: repo.repo,
                            comment_id: loadingComment.data.id,
                            body: upgradeMessage
                        });
                        return;
                    }
                    // Initialize bot for LLM calls
                    const options = getOptionsFn();
                    const aiOptions = new options_2.AIOptions(options.lightModel, options.lightTokenLimits);
                    const bot = new bot_1.Bot(options, aiOptions);
                    // Run the audit to generate fixes
                    const prompts = new prompts_1.Prompts();
                    await (0, review_1.run)(context, options, prompts);
                    // Update loading comment with success message
                    await context.octokit.issues.updateComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        comment_id: loadingComment.data.id,
                        body: '✅ Automated fixes generated successfully!'
                    });
                    (0, events_1.trackEvent)('AUTO_FIX_COMPLETED', {
                        repo: repoFullName,
                        tier,
                        quota: quotaResult.quota
                    });
                    console.log('[ISSUE COMMAND] Fix generation completed', {
                        repo: repoFullName,
                        quota: quotaResult.quota
                    });
                }
                catch (fixErr) {
                    // Update loading comment with error
                    await context.octokit.issues.updateComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        comment_id: loadingComment.data.id,
                        body: `❌ Failed to generate automated fixes: ${fixErr.message}`
                    });
                    throw fixErr;
                }
            });
        }
        catch (err) {
            sentry_1.Sentry?.captureException?.(err, { extra: { issueNumber, repo: repoFullName } });
            (0, events_1.trackError)(err, { issueNumber, repo: repoFullName, flow: 'auto_fix' });
            console.error('[ISSUE COMMAND] Fix generation failed', {
                issueNumber,
                repo: repoFullName,
                error: err.message,
                stack: err.stack
            });
        }
    }
    /**
     * Handle !prix help command
     */
    async function handleHelpCommand(context, isPR, repoFullName, issueNumber) {
        const repo = context.repo();
        const helpMessage = `## 🤖 Prix AI Commands

### Available Commands

**On Issues:**
- \`!prix plan\` - Generate an implementation plan for the issue

**On Pull Requests:**
- \`!prix fix\` - Generate automated fixes for the PR (requires authorization)
- \`!prix plan\` - Generate an implementation plan (coming soon)

### Authorization
- \`!prix fix\` can only be triggered by: PR author, repo owner, or collaborators with write access
- \`!prix plan\` is available to all users

### Need Help?
For more information, visit [Prix AI Documentation](https://github.com/prix-ai/prix-ai)
`;
        await context.octokit.issues.createComment({
            owner: repo.owner,
            repo: repo.repo,
            issue_number: issueNumber,
            body: helpMessage
        });
        console.log('[ISSUE COMMAND] Help message posted', {
            repo: repoFullName,
            issueNumber
        });
    }
};
//# sourceMappingURL=index.js.map