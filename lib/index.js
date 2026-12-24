"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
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
const api_checkout_1 = require("./src/api-checkout");
const bot_1 = require("./src/bot");
const options_2 = require("./src/options");
const utils_1 = require("./src/utils");
const review_3 = require("./src/review");
const autofix_1 = require("./src/autofix");
const command_parser_1 = require("./src/command-parser");
const queue_1 = require("./src/queue");
const concurrency_1 = require("./src/concurrency");
// Import COMMENT_TAG to identify bot comments correctly
const COMMENT_TAG = '<!-- This is an auto-generated comment by PRIX AI -->';
const debug = process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => { };
/**
 * Fetch and parse existing PR review comments
 * This is the KEY FIX: instead of rerunning audit (which may produce different results),
 * we parse the comments that were ALREADY posted to GitHub
 */
async function parseExistingReviewComments(octokit, owner, repo, prNumber) {
    console.log(`[FIX PIPELINE] Fetching existing review comments for PR #${prNumber}...`);
    try {
        // Fetch all review comments on the PR
        const { data: reviewComments } = await octokit.pulls.listReviewComments({
            owner,
            repo,
            pull_number: prNumber,
            per_page: 100
        });
        // Also fetch issue comments (for summary comments)
        const { data: issueComments } = await octokit.issues.listComments({
            owner,
            repo,
            issue_number: prNumber,
            per_page: 100
        });
        console.log(`[FIX PIPELINE] Found ${reviewComments.length} review comments, ${issueComments.length} issue comments`);
        const suggestions = [];
        // Parse review comments (line-specific issues)
        for (const comment of reviewComments) {
            // Skip non-bot comments - use correct marker
            if (!comment.body?.includes(COMMENT_TAG)) {
                console.log(`[FIX PIPELINE] Skipping non-bot comment on ${comment.path}:${comment.line}`);
                continue;
            }
            console.log(`[FIX PIPELINE] Parsing bot comment on ${comment.path}:${comment.line}`);
            const parsed = parseReviewCommentBody(comment.body, comment.path, comment.line || 1);
            if (parsed) {
                console.log(`[FIX PIPELINE] Successfully parsed: ${parsed.title} (${parsed.severity})`);
                suggestions.push({
                    filename: parsed.filename,
                    startLine: parsed.startLine,
                    endLine: parsed.endLine,
                    description: `${parsed.title}: ${parsed.description}`,
                    remedy: parsed.remedy || '',
                    confidence: parsed.confidence,
                    severity: parsed.severity
                });
            }
            else {
                console.log(`[FIX PIPELINE] Failed to parse comment body on ${comment.path}:${comment.line}`);
            }
        }
        // Parse issue comments for summary/batch issues
        for (const comment of issueComments) {
            if (!comment.body?.includes(COMMENT_TAG))
                continue;
            // Look for embedded fix blocks in the issue comment
            const fixBlockMatch = comment.body.match(/<summary>🛠 Suggested Fix<\/summary>[\s\S]*?```diff\n([\s\S]*?)\n```/);
            if (fixBlockMatch) {
                console.log(`[FIX PIPELINE] Found embedded fix in issue comment`);
            }
        }
        console.log(`[FIX PIPELINE] Successfully parsed ${suggestions.length} fixable suggestions from review comments`);
        return suggestions;
    }
    catch (err) {
        console.error(`[FIX PIPELINE] Failed to parse review comments: ${err.message}`);
        return [];
    }
}
/**
 * Parse a single review comment body to extract issue metadata
 * Parses the ACTUAL format used by commenter.ts bufferReviewComment()
 */
function parseReviewCommentBody(body, path, line) {
    try {
        debug(`[FIX PIPELINE DEBUG] Parsing comment body for ${path}:${line}`);
        debug(`[FIX PIPELINE DEBUG] Body preview: ${body.substring(0, 200)}...`);
        // Extract severity from emoji - format: "🔴 Critical | Critical Runtime Issue"
        const severityMatch = body.match(/^(🔴|🟠|🟡|🔵)/m);
        const severity = severityMatch
            ? {
                '🔴': 'critical',
                '🟠': 'major',
                '🟡': 'minor',
                '🔵': 'info'
            }[severityMatch[1]] || 'minor'
            : 'minor';
        // Extract title from italic text: *title*
        const titleMatch = body.match(/\*\*?([^*\n]+)\*\*?/);
        const title = titleMatch ? titleMatch[1].trim() : 'Unknown Issue';
        // Extract description - text after title, before confidence section or AI Assistant
        // Format varies, try multiple patterns
        let description = '';
        // Pattern 1: Between title and "**Confidence:**"
        const descMatch1 = body.match(/\*[^*]+\*\n\n([\s\S]*?)(?=\n\n\*\*Confidence:|### 🤖 AI Assistant|<details)/);
        if (descMatch1) {
            description = descMatch1[1].trim();
        }
        else {
            // Pattern 2: Between severity line and confidence
            const descMatch2 = body.match(/[🔴🟠🟡🔵] [^\n]+\n\n([\s\S]*?)(?=\n\n\*\*Confidence:|### 🤖 AI Assistant|<details)/);
            if (descMatch2) {
                description = descMatch2[1].trim();
            }
        }
        // Extract confidence percentage: "(85%)" or "Confidence: High (85%)"
        const confidenceMatch = body.match(/\((\d+)%\)/);
        const confidence = confidenceMatch
            ? parseInt(confidenceMatch[1]) / 100
            : 0.5;
        // Look for embedded fix in <details> block with Suggested Fix
        // Format: <summary>🛠 Suggested Fix</summary>...```diff...```
        let remedy;
        const fixBlockMatch = body.match(/<summary>🛠 Suggested Fix<\/summary>[\s\S]*?```diff\n([\s\S]*?)\n```/);
        if (fixBlockMatch) {
            remedy = fixBlockMatch[1].trim();
            debug(`[FIX PIPELINE DEBUG] Found embedded fix, length: ${remedy.length}`);
        }
        else {
            // Try alternative pattern without details block
            const simpleFixMatch = body.match(/```diff\n([\s\S]*?)\n```/);
            if (simpleFixMatch) {
                remedy = simpleFixMatch[1].trim();
                debug(`[FIX PIPELINE DEBUG] Found simple fix block, length: ${remedy.length}`);
            }
        }
        // Only include comments that have actionable content
        if (!description && !remedy) {
            debug(`[FIX PIPELINE] Skipping comment without actionable content: ${path}:${line}`);
            debug(`[FIX PIPELINE DEBUG] title: "${title}", description: "${description?.substring(0, 50)}..."`);
            return null;
        }
        console.log(`[FIX PIPELINE] Parsed issue: "${title}" (${severity}) with ${remedy ? 'fix' : 'no fix'}`);
        return {
            filename: path,
            startLine: line,
            endLine: line,
            title,
            description,
            severity,
            confidence,
            remedy
        };
    }
    catch (err) {
        console.warn(`[FIX PIPELINE] Failed to parse comment body for ${path}:${line}:`, err);
        return null;
    }
}
// Process locking to prevent duplicate plan generation
const activeIssuePlans = new Map();
const repoLocks = new Set();
const completedPlans = new Set(); // tracks "${repoFullName}:${issueNumber}" for completed plans
const reviewedPRs = new Map(); // tracks "${repoFullName}:${prNumber}" -> head.sha for last review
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
    // Force log level to warn for the app and its sub-loggers (silences HTTP noise)
    ;
    app.log.level = 'warn';
    // Override landing page to stop asset requests (robot.svg, primer.css, etc.)
    if (getRouter) {
        const router = getRouter();
        router.get('/', (req, res) => res.status(200).send('PRIX AI Auditor is active.'));
        router.get('/probot', (req, res) => res.status(200).send('PRIX AI Auditor is active.'));
        router.get('/health', (req, res) => res.status(200).json({
            status: 'ok',
            uptime: process.uptime(),
            timestamp: new Date().toISOString()
        }));
        router.get('/ready', (req, res) => res.status(200).json({
            ready: true,
            checks: {
                queueDepth: (0, queue_1.getQueueLength)(),
                aiConcurrencyHits: (0, concurrency_1.getAiLimitHits)()
            },
            uptime: process.uptime()
        }));
    }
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
    // Log incoming webhooks (debug level only)
    app.onAny(async (context) => {
        const payload = context.payload;
        debug('[WEBHOOK RECEIVED]', {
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
            const allowedOrigins = [
                'https://www.prixai.xyz',
                'https://prixai.xyz',
                'http://localhost:3000'
            ];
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
        // Optional shared-secret auth guard for mount / toggle-install routes
        const requirePrixApiAuth = (req, res, next) => {
            const secret = process.env.PRIX_API_SECRET;
            if (!secret) {
                return next();
            }
            const authHeader = req.headers.authorization || '';
            if (authHeader !== `Bearer ${secret}`) {
                return res.status(401).json({ success: false, error: 'Unauthorized' });
            }
            next();
        };
        // Mount Endpoint
        router.post('/github/mount', requirePrixApiAuth, async (req, res) => {
            try {
                const result = await (0, mount_1.handleMount)(req.body);
                res.status(result.success ? 200 : 400).json(result);
            }
            catch (err) {
                app.log.error(`API Error: ${err.message}`);
                res.status(500).json({ success: false, error: 'Internal Server Error' });
            }
        });
        // Toggle Install Endpoint — add/remove a specific repo from the installation
        router.post('/github/toggle-install', requirePrixApiAuth, async (req, res) => {
            try {
                const { installationId, repositoryId, action } = req.body;
                if (!installationId ||
                    !repositoryId ||
                    !['add', 'remove'].includes(action)) {
                    return res.status(400).json({
                        success: false,
                        error: 'Missing or invalid fields: installationId, repositoryId, action'
                    });
                }
                const { octokit } = await (0, mount_1.createInstallationOctokit)(installationId);
                if (action === 'add') {
                    await octokit.request('PUT /user/installations/{installation_id}/repositories/{repository_id}', {
                        installation_id: installationId,
                        repository_id: repositoryId
                    });
                }
                else {
                    await octokit.request('DELETE /user/installations/{installation_id}/repositories/{repository_id}', {
                        installation_id: installationId,
                        repository_id: repositoryId
                    });
                }
                res.json({ success: true });
            }
            catch (err) {
                app.log.error(`Toggle Install Error: ${err.message}`);
                res.status(500).json({ success: false, error: err.message });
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
    // Helper to initialize options from environment variables (100% plug-and-play)
    const getOptions = () => {
        const primaryModel = options_1.Options.getEnvModel();
        const lightModel = options_1.Options.getEnvLightModel();
        return new options_1.Options(process.env.LOG_LEVEL === 'debug', // DEBUG from env
        false, // DISABLE_REVIEW
        false, // DISABLE_RELEASE_NOTES
        '0', // MAX_FILES
        false, // REVIEW_SIMPLE_CHANGES
        false, // REVIEW_COMMENT_LGTM
        null, // PATH_FILTERS
        '', // SYSTEM_MESSAGE
        lightModel, // OPENROUTER_LIGHT_MODEL (defaults to OPENROUTER_MODEL)
        primaryModel, // OPENROUTER_MODEL
        process.env.MODEL_TEMPERATURE || '0.0', process.env.RETRIES || '3', process.env.TIMEOUT_MS || '120000', process.env.CONCURRENCY_LIMIT || '6', process.env.GITHUB_CONCURRENCY_LIMIT || '6', process.env.API_BASE_URL || 'https://openrouter.ai/api/v1', process.env.LANGUAGE || 'en-US', process.env.CREATE_REMEDY_PR === 'true', process.env.ENABLE_AUTO_PR === 'true', process.env.STRICT_MODE === 'true');
    };
    // 1. Event Listeners for PR Audit
    app.on([
        'pull_request.opened',
        'pull_request.synchronize',
        'pull_request.reopened'
    ], async (context) => {
        const { queued, error: queueError } = await (0, queue_1.enqueueTask)(async () => {
            // Use separate outer PR limiter so inner LLM calls can never deadlock
            const prLimit = (0, concurrency_1.getPrLimit)();
            return prLimit(async () => {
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
                let userPlan = 'free';
                let usageWarning;
                let skipReason;
                const githubId = payload.repository.owner.id;
                const repoFullName = payload.repository.full_name;
                try {
                    const isPrivate = payload.repository.private;
                    const eligibility = await (0, eligibility_1.verifyEligibility)(githubId, repoFullName, isPrivate, 'review');
                    userPlan = eligibility.plan;
                    usageWarning = eligibility.warning;
                    if (!eligibility.eligible) {
                        skipReason = eligibility.reason;
                        (0, events_1.trackEvent)('AUDIT_SKIPPED', {
                            repo: repoFullName,
                            reason: eligibility.reason,
                            plan: eligibility.plan,
                            prsUsed: eligibility.prsUsed
                        });
                    }
                }
                catch (eligibilityErr) {
                    app.log.error(`Error during eligibility check: ${eligibilityErr.message}`);
                    return;
                }
                // --- END ELIGIBILITY GATE ---
                // Silently skip if not eligible (already logged above)
                if (skipReason)
                    return;
                // Skip review on reopen if no new commits since last review
                if (payload.action === 'reopened') {
                    const reviewKey = `${repo.owner}/${repo.repo}:${prNumber}`;
                    const lastReviewedSha = reviewedPRs.get(reviewKey);
                    const currentSha = payload.pull_request.head.sha;
                    if (lastReviewedSha && lastReviewedSha === currentSha) {
                        app.log.info(`Skipping review for reopened PR #${prNumber} — no new commits since last review`);
                        (0, events_1.trackEvent)('PR_REVIEW_SKIPPED_REOPEN', {
                            prNumber,
                            repo: `${repo.owner}/${repo.repo}`
                        });
                        return;
                    }
                }
                try {
                    const options = getOptions();
                    const prompts = new prompts_1.Prompts();
                    const tempDir = (0, path_1.join)((0, os_1.tmpdir)(), `prix_audit_${payload.pull_request.id}_${Date.now()}`);
                    await context_1.als.run({
                        probotContext: context,
                        octokit: context.octokit,
                        repo: context.repo(),
                        workingDir: tempDir
                    }, async () => {
                        try {
                            // Reviews fetch files via GitHub API; only clone locally when auto-remedy PRs require git
                            if (options.createRemedyPR || options.enableAutoPR) {
                                await (0, checkout_1.checkoutRepo)(tempDir);
                            }
                            (0, octokit_1.setOctokit)(context.octokit);
                            const auditResult = await (0, review_1.run)(context, options, prompts, userPlan);
                            // Track reviewed SHA to skip redundant reviews on reopen
                            const prReviewKey = `${repo.owner}/${repo.repo}:${prNumber}`;
                            reviewedPRs.set(prReviewKey, payload.pull_request.head.sha);
                            if (!auditResult.skipped) {
                                (0, events_1.trackEvent)('PR_REVIEW_COMPLETED', {
                                    prNumber,
                                    repo: `${repo.owner}/${repo.repo}`
                                });
                                try {
                                    const githubId = payload.repository.owner.id;
                                    const repoFullName = payload.repository.full_name;
                                    await (0, eligibility_1.logAuditCompletion)(githubId, repoFullName, prNumber);
                                    app.log.info(`Successfully logged audit completion for ${repoFullName} PR #${prNumber}`);
                                }
                                catch (logErr) {
                                    app.log.error(`Failed to log audit completion: ${logErr.message}`);
                                }
                            }
                            if (usageWarning) {
                                try {
                                    await context.octokit.issues.createComment({
                                        owner: repo.owner,
                                        repo: repo.repo,
                                        issue_number: prNumber,
                                        body: usageWarning
                                    });
                                    app.log.info(`Posted usage warning on PR #${prNumber}`);
                                }
                                catch (warnErr) {
                                    app.log.error(`Failed to post usage warning: ${warnErr.message}`);
                                }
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
                }
            });
        });
        if (!queued) {
            app.log.warn(`[QUEUE] PR event dropped: ${queueError}`);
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
        const { queued, error: queueError } = await (0, queue_1.enqueueTask)(async () => {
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
        if (!queued) {
            app.log.warn(`[QUEUE] Review comment event dropped: ${queueError}`);
        }
    });
    // 5. Unified Issue Comment Command Handler
    app.on('issue_comment', async (context) => {
        const { queued, error: queueError } = await (0, queue_1.enqueueTask)(async () => {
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
                    await handlePlanCommand(context, parsed, isPR, repoFullName, issueNumber, commenter, getOptions);
                    break;
                case 'fix':
                    await handleFixCommand(context, parsed, isPR, repoFullName, issueNumber, commenter, getOptions);
                    break;
                case 'review':
                    await handleReviewCommand(context, parsed, isPR, repoFullName, issueNumber, commenter, getOptions);
                    break;
                case 'help':
                    await handleHelpCommand(context, isPR, repoFullName, issueNumber);
                    break;
                default:
                    console.log('[ISSUE COMMAND] Unknown command', {
                        command: parsed.command
                    });
            }
        });
        if (!queued) {
            app.log.warn(`[QUEUE] Issue comment event dropped: ${queueError}`);
        }
    });
    /**
     * Handle !prix plan command
     * FIXED: Webhook responds immediately, plan generation runs async
     */
    async function handlePlanCommand(context, parsed, isPR, repoFullName, issueNumber, commenter, getOptionsFn) {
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
        // Only repo owner can trigger plan generation
        const repoOwner = payload.repository.owner.login;
        if (commenter !== repoOwner) {
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: `> [!WARNING]
> Only the repository owner can generate implementation plans.
>
> [Get your own Prix AI →](https://prixai.xyz)`
            });
            return;
        }
        // Check if plan was already generated for this issue
        const planKey = `${repoFullName}:${issueNumber}`;
        if (completedPlans.has(planKey)) {
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: `> [!NOTE]
> A plan has already been generated for this issue. Duplicate planning is not allowed.
>
> [Get Prix AI →](https://prixai.xyz)`
            });
            return;
        }
        // Consolidated Eligibility Check (Consumption + Repo Selection + Private Repo)
        const eligibility = await (0, eligibility_1.verifyEligibility)(context.payload.repository.owner.id, repoFullName, context.payload.repository.private, 'plan');
        if (!eligibility.eligible) {
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: `❌ **Planning Ineligible**: ${eligibility.reason}${eligibility.usageUsed !== undefined
                    ? `\n\nUsage: ${eligibility.usageUsed}/${eligibility.usageLimit} units used.`
                    : ''}`
            });
            console.log('[ISSUE COMMAND] Planning ineligible', {
                repo: repoFullName,
                reason: eligibility.reason
            });
            return;
        }
        const usgWarning = eligibility.warning;
        const lockKey = `${repoFullName}:${issueNumber}`;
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
                await processPlanGeneration(context, repo, repoFullName, issueNumber, payload, placeholderCommentId, getOptionsFn, eligibility.plan);
                if (usgWarning) {
                    await context.octokit.issues.createComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        issue_number: issueNumber,
                        body: usgWarning
                    });
                }
            }
            catch (err) {
                console.error('[ISSUE COMMAND] Async plan generation failed', {
                    repo: repoFullName,
                    issueNumber,
                    error: err.message,
                    stack: err.stack
                });
                sentry_1.Sentry?.captureException?.(err, {
                    extra: { issueNumber, repo: repoFullName }
                });
                (0, events_1.trackError)(err, {
                    issueNumber,
                    repo: repoFullName,
                    flow: 'issue_plan_async'
                });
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
    async function processPlanGeneration(context, repo, repoFullName, issueNumber, payload, placeholderCommentId, getOptionsFn, plan) {
        const tier = plan || 'pro';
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
                const isPaidUser = plan !== 'free' && plan !== 'none';
                const planModel = isPaidUser
                    ? options_1.Options.PAID_PRIMARY_MODEL
                    : options.lightModel;
                const planFallbacks = isPaidUser
                    ? options_1.Options.PAID_PLAN_FALLBACKS
                    : undefined;
                const aiOptions = new options_2.AIOptions(planModel, null);
                const bot = new bot_1.Bot(options, aiOptions, planFallbacks);
                // Generate plan
                const { plan: generatedPlan, metrics } = await (0, issue_planner_1.generatePlan)({
                    tier,
                    owner: repo.owner,
                    repo: repo.repo,
                    ref: context.payload.repository.default_branch,
                    issueNumber,
                    issueTitle: payload.issue.title,
                    issueBody: payload.issue.body || ''
                }, bot);
                // Increment consumption for 'plan' type
                await (0, eligibility_1.incrementConsumption)(context.payload.repository.owner.id, 'plan');
                // Format plan as comment
                let planComment = (0, issue_planner_1.formatPlanAsComment)(generatedPlan);
                // Comment length protection
                if (planComment.length > 60000) {
                    console.warn('[ISSUE PLAN] Plan too long, truncating', {
                        originalLength: planComment.length
                    });
                    planComment =
                        planComment.substring(0, 59000) + '\n\n... (truncated for length)';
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
                // Mark plan as completed to prevent duplicate planning
                completedPlans.add(`${repoFullName}:${issueNumber}`);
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
                        body: `❌ Failed to generate implementation plan: ${err instanceof bot_1.AllModelsFailedError
                            ? 'Our AI servers are currently experiencing high demand. Please try again in a few minutes. If the issue persists, contact support.'
                            : err.message}`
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
            // Consolidated Eligibility Check (Consumption + Repo Selection + Private Repo)
            const eligibility = await (0, eligibility_1.verifyEligibility)(context.payload.repository.owner.id, repoFullName, context.payload.repository.private, 'fix');
            if (!eligibility.eligible) {
                await context.octokit.issues.createComment({
                    owner: repo.owner,
                    repo: repo.repo,
                    issue_number: issueNumber,
                    body: `❌ **Fix Ineligible**: ${eligibility.reason}${eligibility.usageUsed !== undefined
                        ? `\n\nUsage: ${eligibility.usageUsed}/${eligibility.usageLimit} units used.`
                        : ''}`
                });
                console.log('[ISSUE COMMAND] Fix ineligible', {
                    repo: repoFullName,
                    reason: eligibility.reason
                });
                return;
            }
            const fixWarning = eligibility.warning;
            // Create a safe, isolated execution context
            await context_1.als.run({
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo()
            }, async () => {
                (0, octokit_1.setOctokit)(context.octokit);
                // Declare workingDir at top of scope for cleanup in finally block
                let workingDir;
                let askpassPath;
                let prevGitAskpass;
                // Post loading comment
                const loadingComment = await context.octokit.issues.createComment({
                    owner: repo.owner,
                    repo: repo.repo,
                    issue_number: issueNumber,
                    body: '🔄 Generating automated fixes... This may take a moment.'
                });
                try {
                    // Increment consumption for 'fix' type
                    await (0, eligibility_1.incrementConsumption)(context.payload.repository.owner.id, 'fix');
                    // Initialize bot for LLM calls
                    const options = getOptionsFn();
                    // CRITICAL: Set createRemedyPR to true to bypass event type check in review.ts
                    // This allows !prix fix to run from issue_comment events
                    options.createRemedyPR = true;
                    const isPaidUser = eligibility.plan !== 'free' && eligibility.plan !== 'none';
                    const fixModel = isPaidUser
                        ? options_1.Options.PAID_PRIMARY_MODEL
                        : options.lightModel;
                    const fixFallbacks = isPaidUser
                        ? options_1.Options.PAID_AUTOFIX_FALLBACKS
                        : undefined;
                    const aiOptions = new options_2.AIOptions(fixModel, null);
                    const bot = new bot_1.Bot(options, aiOptions, fixFallbacks);
                    // ARCHITECTURE FIX: Parse existing review comments instead of rerunning audit
                    // This ensures we use the SAME issues that were actually posted to GitHub
                    console.log('[ISSUE COMMAND] Parsing existing review comments for fixes...');
                    const existingSuggestions = await parseExistingReviewComments(context.octokit, repo.owner, repo.repo, prContext.prNumber);
                    console.log('[ISSUE COMMAND] Parsed existing suggestions:', {
                        count: existingSuggestions.length,
                        suggestions: existingSuggestions.map(s => ({
                            file: s.filename,
                            line: s.startLine,
                            severity: s.severity
                        }))
                    });
                    // CRITICAL FIX: Fetch full PR metadata for remedy PR creation
                    // issue_comment events don't have context.payload.pull_request
                    console.log(`[ISSUE COMMAND] Fetching PR #${prContext.prNumber} metadata...`);
                    const { data: prData } = await context.octokit.pulls.get({
                        owner: repo.owner,
                        repo: repo.repo,
                        pull_number: prContext.prNumber
                    });
                    console.log(`[ISSUE COMMAND] PR metadata fetched: ${prData.title} (base: ${prData.base.ref}, head: ${prData.head.sha.substring(0, 7)})`);
                    // CRITICAL FIX: Checkout repository for git operations
                    // issue_comment events don't have a checked-out repo like pull_request events do
                    const tempDir = (0, path_1.join)((0, os_1.tmpdir)(), `prix-fix-${repo.owner}-${repo.repo}-${prContext.prNumber}-${Date.now()}`);
                    let token;
                    if (existingSuggestions.length > 0) {
                        console.log(`[ISSUE COMMAND] Checking out repository to ${tempDir}...`);
                        try {
                            // Get installation token for cloning
                            const installationId = context.payload.installation?.id;
                            if (!installationId) {
                                throw new Error('No installation ID found in payload');
                            }
                            const tokenResp = await context.octokit.apps.createInstallationAccessToken({
                                installation_id: installationId
                            });
                            token = tokenResp.data.token;
                            // Create temp directory
                            const { mkdirSync, existsSync, writeFileSync } = await Promise.resolve().then(() => __importStar(require('fs')));
                            if (existsSync(tempDir)) {
                                (0, fs_1.rmSync)(tempDir, { recursive: true, force: true });
                            }
                            mkdirSync(tempDir, { recursive: true });
                            // SECURITY: Use GIT_ASKPASS instead of embedding token in clone URL
                            // Write askpass outside tempDir so git clone '.' sees an empty target
                            askpassPath = (0, path_1.join)((0, os_1.tmpdir)(), '.git-askpass-' + Date.now());
                            const isWin = process.platform === 'win32';
                            writeFileSync(askpassPath, isWin
                                ? `@echo off\r\necho ${token}\r\n`
                                : `#!/bin/sh\necho "${token}"\n`, isWin ? {} : { mode: 0o700 });
                            const askpassEnv = { GIT_ASKPASS: askpassPath };
                            const cloneUrl = `https://github.com/${repo.owner}/${repo.repo}.git`;
                            console.log(`[ISSUE COMMAND] Cloning ${repo.owner}/${repo.repo}...`);
                            const cloneResult = (0, utils_1.prixSpawn)('git', [
                                'clone',
                                '--quiet',
                                '--depth=1',
                                '--no-checkout',
                                cloneUrl,
                                '.'
                            ], { cwd: tempDir, env: askpassEnv });
                            if (cloneResult.status !== 0) {
                                throw new Error(`Git clone failed: ${cloneResult.stderr}`);
                            }
                            // Fetch and checkout the specific commit from the HEAD repo (could be a fork)
                            const headCloneUrl = `https://github.com/${prData.head.repo.full_name}.git`;
                            const fetchResult = (0, utils_1.prixSpawn)('git', ['fetch', '--depth=1', headCloneUrl, prData.head.sha], { cwd: tempDir, env: askpassEnv });
                            if (fetchResult.status !== 0) {
                                throw new Error(`Git fetch failed: ${fetchResult.stderr}`);
                            }
                            const checkoutResult = (0, utils_1.prixSpawn)('git', ['checkout', prData.head.sha], { cwd: tempDir });
                            if (checkoutResult.status !== 0) {
                                throw new Error(`Git checkout failed: ${checkoutResult.stderr}`);
                            }
                            prevGitAskpass = process.env.GIT_ASKPASS;
                            process.env.GIT_ASKPASS = askpassPath;
                            // Configure git user for commits
                            (0, utils_1.prixSpawn)('git', ['config', 'user.name', 'github-actions[bot]'], { cwd: tempDir });
                            (0, utils_1.prixSpawn)('git', [
                                'config',
                                'user.email',
                                'github-actions[bot]@users.noreply.github.com'
                            ], { cwd: tempDir });
                            workingDir = tempDir;
                            console.log(`[ISSUE COMMAND] Repository checked out successfully to ${workingDir}`);
                            // Update ALS context with workingDir for createRemedyPR
                            const currentStore = context_1.als.getStore();
                            if (currentStore) {
                                ;
                                currentStore.workingDir = workingDir;
                            }
                        }
                        catch (checkoutErr) {
                            console.error(`[ISSUE COMMAND] Failed to checkout repo: ${checkoutErr.message}`);
                            // Update loading comment with error
                            await context.octokit.issues.updateComment({
                                owner: repo.owner,
                                repo: repo.repo,
                                comment_id: loadingComment.data.id,
                                body: `❌ Failed to checkout repository: ${checkoutErr.message}`
                            });
                            return;
                        }
                    }
                    // Create remedy PR if we have suggestions
                    let prResult;
                    // Hoisted counters for accurate fix reporting across scopes
                    let successfullyFixedCount = 0;
                    let skippedCount = 0;
                    if (existingSuggestions.length > 0) {
                        console.log('[ISSUE COMMAND] Creating remedy PR with parsed suggestions...');
                        // Ensure workingDir is set before proceeding
                        if (!workingDir) {
                            throw new Error('Working directory not initialized - repository checkout failed');
                        }
                        // =============================================================================
                        // NEW AI AUTOFIX PIPELINE: Generate remedies via LLM for issues without fixes
                        // =============================================================================
                        console.log(`[AUTOFIX] Generating LLM remedies for ${existingSuggestions.length} issues...`);
                        const heavyBot = new bot_1.Bot(options, aiOptions);
                        const enhancedSuggestions = [];
                        // Prepare issues for grouped processing
                        const issuesToProcess = [];
                        const suggestionsWithRemedies = [];
                        for (const suggestion of existingSuggestions) {
                            // Skip if already has a remedy from the comment
                            if (suggestion.remedy && suggestion.remedy.length > 10) {
                                console.log(`[AUTOFIX] Skipping ${suggestion.filename}:${suggestion.startLine} - already has remedy`);
                                suggestionsWithRemedies.push(suggestion);
                                continue;
                            }
                            // Parse into structured issue
                            const issue = (0, autofix_1.parseReviewToIssue)(suggestion.description?.split(':')[0] || 'Fix needed', suggestion.description || 'Fix this issue', suggestion.severity || 'minor', suggestion.filename, suggestion.startLine, suggestion.endLine);
                            // Check if autofixable
                            const autofixableCategories = [
                                'performance',
                                'security',
                                'reliability',
                                'syntax',
                                'logic',
                                'api'
                            ];
                            const isAutofixable = autofixableCategories.includes(issue.category) ||
                                issue.severity === 'critical' ||
                                issue.severity === 'major';
                            if (!isAutofixable) {
                                console.log(`[AUTOFIX] Skipping ${issue.category}/${issue.severity} issue - not autofixable`);
                                suggestionsWithRemedies.push(suggestion);
                                continue;
                            }
                            issuesToProcess.push({
                                issue,
                                location: {
                                    filename: suggestion.filename,
                                    startLine: suggestion.startLine,
                                    endLine: suggestion.endLine
                                },
                                originalSuggestion: suggestion
                            });
                        }
                        // Process issues GROUPED BY FUNCTION (prevents patching conflicts!)
                        console.log(`[AUTOFIX] Processing ${issuesToProcess.length} issues in function groups...`);
                        let autofixResults = [];
                        try {
                            autofixResults = await (0, autofix_1.processGroupedIssues)(issuesToProcess.map(i => ({
                                issue: i.issue,
                                location: i.location
                            })), {
                                apiCheckout: new api_checkout_1.ApiCheckout(context, {
                                    owner: prData.head.repo.owner.login,
                                    repo: prData.head.repo.name,
                                    ref: prData.head.sha,
                                    branch: prData.head.ref
                                }),
                                enabledCategories: [
                                    'performance',
                                    'security',
                                    'reliability',
                                    'syntax',
                                    'logic',
                                    'api'
                                ],
                                maxSeverity: 'major',
                                dryRun: true
                            }, heavyBot);
                        }
                        catch (e) {
                            console.warn(`[AUTOFIX] Direct patching failed (likely a fork permission issue):`, e);
                            // Fallback: Continue without direct patches, createRemedyPR will still work
                            autofixResults = issuesToProcess.map(() => ({
                                success: false,
                                error: 'Direct patching failed (fork permission)'
                            }));
                        }
                        // Map results back to suggestions
                        for (let i = 0; i < issuesToProcess.length; i++) {
                            const { originalSuggestion } = issuesToProcess[i];
                            const result = autofixResults[i];
                            if (result.success &&
                                'patchResult' in result &&
                                result.patchResult?.patchedCode) {
                                const patch = result.patchResult;
                                console.log(`[AUTOFIX] ✓ Generated fix for ${originalSuggestion.filename}:${originalSuggestion.startLine}`);
                                // Extract the changed content as the remedy
                                if (!patch.originalCode || !patch.patchedCode) {
                                    console.log(`[AUTOFIX] Missing code in patch result`);
                                    enhancedSuggestions.push(originalSuggestion);
                                    continue;
                                }
                                const originalLines = patch.originalCode.split('\n');
                                const newLines = patch.patchedCode.split('\n');
                                const llmResponse = 'llmResponse' in result ? result.llmResponse : undefined;
                                const changedContent = (0, autofix_1.extractChangedContent)(originalLines, newLines, originalSuggestion.startLine, originalSuggestion.endLine, llmResponse);
                                if (changedContent) {
                                    enhancedSuggestions.push({
                                        ...originalSuggestion,
                                        startLine: patch.appliedStartLine || originalSuggestion.startLine,
                                        endLine: patch.appliedEndLine || originalSuggestion.endLine,
                                        remedy: changedContent,
                                        fullPatchedContent: patch.patchedCode
                                    });
                                }
                                else {
                                    enhancedSuggestions.push(originalSuggestion);
                                }
                            }
                            else {
                                console.log(`[AUTOFIX] ✗ Failed: ${result.error || 'Unknown'}`);
                                enhancedSuggestions.push(originalSuggestion);
                            }
                        }
                        // Add suggestions that already had remedies
                        enhancedSuggestions.push(...suggestionsWithRemedies);
                        console.log(`[AUTOFIX] Enhanced ${enhancedSuggestions.length} suggestions with LLM-generated fixes`);
                        // Compute actual count of successfully fixed issues (has remedy or full patch)
                        successfullyFixedCount = enhancedSuggestions.filter(s => (s.remedy && s.remedy.length > 0) || s.fullPatchedContent).length;
                        skippedCount = existingSuggestions.length - successfullyFixedCount;
                        console.log(`[AUTOFIX] Successfully fixed: ${successfullyFixedCount}, skipped: ${skippedCount}`);
                        // Use enhanced suggestions (with LLM fixes) for PR creation
                        prResult = await (0, review_3.createRemedyPR)({
                            suggestions: enhancedSuggestions,
                            options,
                            prData: {
                                number: prData.number,
                                baseBranch: prData.base.ref,
                                headSHA: prData.head.sha,
                                owner: repo.owner,
                                repo: repo.repo
                            }
                        });
                        console.log('[ISSUE COMMAND] Remedy PR creation result:', prResult);
                    }
                    else {
                        console.log('[ISSUE COMMAND] No suggestions found in existing review comments');
                    }
                    // CRITICAL FIX: Proper success/failure validation
                    // Only post success if PR was actually created with html_url
                    let finalMessage;
                    if (existingSuggestions.length === 0) {
                        finalMessage =
                            '✅ No fixable issues found in existing review comments';
                    }
                    else if (prResult?.success && prResult.prUrl) {
                        const skippedReport = skippedCount > 0 ? ` (${skippedCount} skipped)` : '';
                        finalMessage = `✅ **Automated fixes generated and PR created!**\n\n- **PR:** #${prResult.prNumber}\n- **Branch:** \`${prResult.branchName}\`\n- **URL:** ${prResult.prUrl}\n\n*${successfullyFixedCount} of ${existingSuggestions.length} issues fixed${skippedReport}*`;
                    }
                    else {
                        finalMessage = `❌ **Failed to create remedy PR**\n\n${prResult?.error || 'Unknown error during PR creation'}\n\nPlease check the logs for details.`;
                    }
                    await context.octokit.issues.updateComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        comment_id: loadingComment.data.id,
                        body: finalMessage
                    });
                    if (fixWarning) {
                        await context.octokit.issues.createComment({
                            owner: repo.owner,
                            repo: repo.repo,
                            issue_number: issueNumber,
                            body: fixWarning
                        });
                    }
                    (0, events_1.trackEvent)('AUTO_FIX_COMPLETED', {
                        repo: repoFullName,
                        tier: eligibility.plan,
                        quota: eligibility.usageUsed
                    });
                    console.log('[ISSUE COMMAND] Fix generation completed', {
                        repo: repoFullName,
                        quota: eligibility.usageUsed
                    });
                }
                catch (fixErr) {
                    // Update loading comment with error
                    await context.octokit.issues.updateComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        comment_id: loadingComment.data.id,
                        body: `❌ Failed to generate automated fixes: ${fixErr instanceof bot_1.AllModelsFailedError
                            ? 'Our AI servers are currently experiencing high demand. Please try again in a few minutes. If the issue persists, contact support.'
                            : fixErr.message}`
                    });
                    throw fixErr;
                }
                finally {
                    if (askpassPath) {
                        try {
                            if (process.env.GIT_ASKPASS === askpassPath) {
                                process.env.GIT_ASKPASS = prevGitAskpass;
                            }
                            (0, fs_1.rmSync)(askpassPath, { force: true });
                            console.log(`[ISSUE COMMAND] Cleaned up GIT_ASKPASS script: ${askpassPath}`);
                        }
                        catch (cleanupErr) {
                            console.warn(`[ISSUE COMMAND] Failed to cleanup askpass: ${cleanupErr.message}`);
                        }
                    }
                    // CRITICAL: Cleanup temp directory to avoid disk space issues
                    if (workingDir) {
                        try {
                            (0, fs_1.rmSync)(workingDir, { recursive: true, force: true });
                            console.log(`[ISSUE COMMAND] Cleaned up temp directory: ${workingDir}`);
                        }
                        catch (cleanupErr) {
                            console.warn(`[ISSUE COMMAND] Failed to cleanup temp directory: ${cleanupErr.message}`);
                        }
                    }
                }
            });
        }
        catch (err) {
            sentry_1.Sentry?.captureException?.(err, {
                extra: { issueNumber, repo: repoFullName }
            });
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
     * Handle !prix review command (Pro-only forced review for oversized PRs)
     */
    async function handleReviewCommand(context, parsed, isPR, repoFullName, issueNumber, commenter, getOptionsFn) {
        const repo = context.repo();
        const { payload } = context;
        console.log('[ISSUE COMMAND] Processing review command', {
            repo: repoFullName,
            issueNumber,
            isPR,
            commenter
        });
        // Only allow review on PRs
        if (!isPR) {
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: '⚠️ `!prix review` is only available on Pull Requests, not Issues.'
            });
            return;
        }
        // Eligibility check — plan must be 'pro'
        let userPlan = 'free';
        try {
            const isPrivate = payload.repository.private;
            const eligibility = await (0, eligibility_1.verifyEligibility)(context.payload.repository.owner.id, repoFullName, isPrivate, 'review');
            userPlan = eligibility.plan;
            if (!eligibility.eligible && eligibility.plan === 'free') {
                await context.octokit.issues.createComment({
                    owner: repo.owner,
                    repo: repo.repo,
                    issue_number: issueNumber,
                    body: '❌ `!prix review` is only available for **Pro** users.\n\n🚀 **Upgrade to Pro** → https://www.prixai.xyz/dashboard/settings/billing\n🎁 **Get PRIX Free Forever** through our Affiliate Program → https://www.prixai.xyz/affiliate'
                });
                return;
            }
            if (userPlan !== 'pro') {
                await context.octokit.issues.createComment({
                    owner: repo.owner,
                    repo: repo.repo,
                    issue_number: issueNumber,
                    body: '❌ `!prix review` is only available for **Pro** users.\n\n🚀 **Upgrade to Pro** → https://www.prixai.xyz/dashboard/settings/billing'
                });
                return;
            }
        }
        catch (eligibilityErr) {
            app.log.error(`Eligibility check failed for review command: ${eligibilityErr.message}`);
            await context.octokit.issues.createComment({
                owner: repo.owner,
                repo: repo.repo,
                issue_number: issueNumber,
                body: '❌ Could not verify your plan. Please try again later.'
            });
            return;
        }
        // Post "Reviewing..." placeholder
        const placeholder = await context.octokit.issues.createComment({
            owner: repo.owner,
            repo: repo.repo,
            issue_number: issueNumber,
            body: '⏳ **Force Reviewing this PR...**\n\nThis PR exceeded the auto-review size threshold but is being reviewed because you used `!prix review`.'
        });
        console.log('[ISSUE COMMAND] Starting force review', {
            repo: repoFullName,
            prNumber: issueNumber,
            plan: userPlan
        });
        try {
            const options = getOptionsFn();
            const prompts = new prompts_1.Prompts();
            await (0, review_1.run)(context, options, prompts, userPlan, true);
            // Update placeholder with success message
            await context.octokit.issues.updateComment({
                owner: repo.owner,
                repo: repo.repo,
                comment_id: placeholder.data.id,
                body: '✅ **Force Review Complete** — Review results are posted above.'
            });
            console.log('[ISSUE COMMAND] Force review completed', {
                repo: repoFullName,
                prNumber: issueNumber
            });
        }
        catch (err) {
            app.log.error(`Force review failed: ${err.message}`);
            // Update placeholder with error
            try {
                await context.octokit.issues.updateComment({
                    owner: repo.owner,
                    repo: repo.repo,
                    comment_id: placeholder.data.id,
                    body: '❌ **Force Review Failed**\n\nAn error occurred during the review. Please try again or contact support@prixai.xyz'
                });
            }
            catch (updateErr) {
                // Ignore update errors
            }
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
- \`!prix review\` - Force review of oversized PRs (Pro only)
- \`!prix plan\` - Generate an implementation plan (coming soon)

### Authorization
- \`!prix fix\` can only be triggered by: PR author, repo owner, or collaborators with write access
- \`!prix review\` can only be triggered by Pro users
- \`!prix plan\` can only be triggered by the repository owner

---

> [Get Prix AI →](https://prixai.xyz)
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