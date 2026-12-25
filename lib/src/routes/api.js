"use strict";
/**
 * PRIX Express API Router
 *
 * Mounts all backend API routes under `/api` with:
 *   - Strict CORS allowlist + credentials support
 *   - Constant-time shared-secret verification (`PRIX_API_SECRET`)
 *   - Raw body capture for exact webhook HMAC verification
 *   - Hardened Auth, GitHub, Billing (Razorpay/PayPal), and Community sub-routers
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.requirePrixApiAuth = requirePrixApiAuth;
exports.registerPrixApiRoutes = registerPrixApiRoutes;
const express_1 = require("express");
const mount_1 = require("../mount");
const session_1 = require("../auth/session");
const constants_1 = require("../billing/constants");
const auth_1 = require("./auth");
const github_routes_1 = require("./github-routes");
const billing_1 = require("./billing");
const community_1 = require("./community");
function requirePrixApiAuth(req, res, next) {
    const secret = process.env.PRIX_API_SECRET;
    if (!secret) {
        if (process.env.NODE_ENV === 'production') {
            return res.status(503).json({ success: false, error: 'API secret not configured' });
        }
        return next();
    }
    const authHeader = typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
    const expected = `Bearer ${secret}`;
    if (!(0, session_1.timingSafeCompare)(authHeader, expected)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    next();
}
function registerPrixApiRoutes(router, logger) {
    router.use((0, express_1.json)({
        limit: '1mb',
        verify: (req, _res, buf) => {
            req.rawBody = buf;
        }
    }));
    // CORS configuration
    router.use((req, res, next) => {
        const origin = req.headers.origin;
        const allowedOrigins = (0, constants_1.getAllowedOrigins)();
        if (origin && allowedOrigins.includes(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Access-Control-Allow-Credentials', 'true');
        }
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Prix-Session, X-CSRF-Token, X-Razorpay-Signature');
        if (req.method === 'OPTIONS') {
            res.sendStatus(200);
            return;
        }
        next();
    });
    // Health Check
    router.get('/health', (_req, res) => {
        res.json({ ok: true, service: 'prix-api' });
    });
    // Mount Endpoint (protected by PRIX_API_SECRET)
    router.post('/github/mount', requirePrixApiAuth, async (req, res) => {
        try {
            const result = await (0, mount_1.handleMount)(req.body);
            res.status(result.success ? 200 : 400).json(result);
        }
        catch (err) {
            logger.error(`API Error: ${err.message}`);
            res.status(500).json({ success: false, error: 'Internal Server Error' });
        }
    });
    // Toggle Install Endpoint (protected by PRIX_API_SECRET)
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
            logger.error(`Toggle Install Error: ${err.message}`);
            res.status(500).json({ success: false, error: 'Failed to toggle repository installation' });
        }
    });
    // Modular Hardened Sub-Routers
    (0, auth_1.registerAuthRoutes)(router, logger);
    (0, github_routes_1.registerGithubRoutes)(router, logger);
    (0, billing_1.registerBillingRoutes)(router, logger);
    (0, community_1.registerCommunityRoutes)(router, logger);
}
//# sourceMappingURL=api.js.map