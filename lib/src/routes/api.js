"use strict";
/**
 * PRIX Express API Router
 *
 * Mounts custom HTTP routes under `/api` with CORS and optional shared-secret
 * authentication via `PRIX_API_SECRET`.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.requirePrixApiAuth = requirePrixApiAuth;
exports.registerPrixApiRoutes = registerPrixApiRoutes;
const express_1 = require("express");
const mount_1 = require("../mount");
const DEFAULT_ALLOWED_ORIGINS = [
    'https://www.prixai.xyz',
    'https://prixai.xyz',
    'http://localhost:3000'
];
function requirePrixApiAuth(req, res, next) {
    const secret = process.env.PRIX_API_SECRET;
    if (!secret) {
        return next();
    }
    const authHeader = req.headers.authorization || '';
    if (authHeader !== `Bearer ${secret}`) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    next();
}
function registerPrixApiRoutes(router, logger) {
    router.use((0, express_1.json)());
    // CORS configuration
    router.use((req, res, next) => {
        const origin = req.headers.origin;
        const extraOrigins = (process.env.PRIX_ALLOWED_ORIGINS || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        const allowedOrigins = [...DEFAULT_ALLOWED_ORIGINS, ...extraOrigins];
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
            logger.error(`Toggle Install Error: ${err.message}`);
            res.status(500).json({ success: false, error: err.message });
        }
    });
}
//# sourceMappingURL=api.js.map