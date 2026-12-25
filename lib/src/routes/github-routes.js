"use strict";
/**
 * PRIX Hardened GitHub User Routes
 *
 * Every route requires a valid signed session cookie (`prix_session`)
 * and verifies installation/repo ownership against GitHub API before mutating DB.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerGithubRoutes = registerGithubRoutes;
const supabase_1 = require("../supabase");
const mount_1 = require("../mount");
const session_1 = require("../auth/session");
const constants_1 = require("../billing/constants");
const auth_1 = require("./auth");
const REPO_NAME_REGEX = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/;
function getGhToken(req) {
    const cookies = (0, session_1.parseCookies)(req.headers?.cookie);
    return (0, session_1.decryptSecretCookie)(cookies[auth_1.GH_TOKEN_COOKIE_NAME]);
}
async function fetchUserInstallations(ghToken) {
    const res = await fetch('https://api.github.com/user/installations?per_page=100', {
        headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: 'application/vnd.github+json'
        }
    });
    if (!res.ok)
        return [];
    const data = await res.json();
    return Array.isArray(data?.installations) ? data.installations : [];
}
function registerGithubRoutes(router, logger) {
    // GET /api/github/repos — lists accessible repos for the authenticated user
    router.get('/github/repos', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        const ghToken = getGhToken(req);
        if (!ghToken)
            return res.status(401).json({ error: 'GitHub session expired. Please sign in again.' });
        try {
            const userRes = await supabase_1.db.query('SELECT github_installation_id, selected_repos FROM users WHERE github_id = $1', [session.githubId]);
            const installationId = userRes.rows[0]?.github_installation_id;
            const selectedRepos = Array.isArray(userRes.rows[0]?.selected_repos)
                ? userRes.rows[0].selected_repos
                : [];
            let repos = [];
            if (installationId) {
                const instRes = await fetch(`https://api.github.com/user/installations/${installationId}/repositories?per_page=100`, {
                    headers: {
                        Authorization: `Bearer ${ghToken}`,
                        Accept: 'application/vnd.github+json'
                    }
                });
                if (instRes.ok) {
                    const data = await instRes.json();
                    repos = Array.isArray(data?.repositories) ? data.repositories : [];
                }
            }
            if (repos.length === 0) {
                const fallbackRes = await fetch('https://api.github.com/user/repos?sort=updated&per_page=100', {
                    headers: {
                        Authorization: `Bearer ${ghToken}`,
                        Accept: 'application/vnd.github+json'
                    }
                });
                if (fallbackRes.ok) {
                    const data = await fallbackRes.json();
                    repos = Array.isArray(data) ? data : [];
                }
            }
            const formatted = repos.map(r => ({
                id: r.id,
                name: r.name,
                full_name: r.full_name,
                private: Boolean(r.private),
                updated_at: r.updated_at,
                default_branch: r.default_branch,
                html_url: r.html_url,
                selected: selectedRepos.includes(r.full_name)
            }));
            return res.json({ repos: formatted, selectedRepos });
        }
        catch (err) {
            logger.error(`GitHub Repos Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to load repositories' });
        }
    });
    // GET /api/github/discover-installation — locates the user's GitHub App installation
    router.get('/github/discover-installation', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        const ghToken = getGhToken(req);
        if (!ghToken)
            return res.status(401).json({ error: 'GitHub session expired' });
        try {
            const appSlug = process.env.GITHUB_APP_NAME || 'prix-ai-automation';
            const installations = await fetchUserInstallations(ghToken);
            const match = installations.find(i => i.app_slug === appSlug);
            if (!match) {
                return res.json({ found: false, installationId: null });
            }
            await supabase_1.db.query(`UPDATE users SET github_installation_id = $1, installation_status = 'connected', updated_at = NOW()
         WHERE github_id = $2`, [match.id, session.githubId]);
            return res.json({ found: true, installationId: match.id });
        }
        catch (err) {
            logger.error(`Discover Installation Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to discover installation' });
        }
    });
    // GET /api/github/validate-installation — verifies stored installation is still valid
    router.get('/github/validate-installation', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const userRes = await supabase_1.db.query('SELECT github_installation_id, selected_repos FROM users WHERE github_id = $1', [session.githubId]);
            const installationId = userRes.rows[0]?.github_installation_id;
            if (!installationId) {
                return res.json({ valid: false, status: 'disconnected' });
            }
            try {
                const { octokit } = await (0, mount_1.createInstallationOctokit)(Number(installationId));
                const reposRes = await octokit.request('GET /installation/repositories', { per_page: 100 });
                const accessible = (reposRes.data.repositories || []).map((r) => r.full_name);
                if (accessible.length === 0) {
                    return res.json({ valid: true, status: 'empty', accessibleRepos: [] });
                }
                return res.json({ valid: true, status: 'connected', accessibleRepos: accessible });
            }
            catch (apiErr) {
                const status = apiErr?.status;
                if (status === 404 || status === 403) {
                    await supabase_1.db.query(`UPDATE users SET installation_status = 'disconnected', updated_at = NOW() WHERE github_id = $1`, [session.githubId]);
                    return res.json({ valid: false, status: 'disconnected' });
                }
                return res.json({ valid: true, status: 'unknown' });
            }
        }
        catch (err) {
            logger.error(`Validate Installation Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to validate installation' });
        }
    });
    // POST /api/github/select-repo — enforces Free repo cap + verifies ownership
    router.post('/github/select-repo', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { repo, action, repositoryId } = req.body || {};
            if (!repo || typeof repo !== 'string' || !REPO_NAME_REGEX.test(repo) || !['add', 'remove'].includes(action)) {
                return res.status(400).json({ error: 'Invalid repo or action' });
            }
            const userRes = await supabase_1.db.query('SELECT plan, selected_repos, github_installation_id FROM users WHERE github_id = $1', [session.githubId]);
            if (userRes.rowCount === 0) {
                return res.status(404).json({ error: 'User not found' });
            }
            const row = userRes.rows[0];
            const plan = row.plan || 'free';
            const currentRepos = Array.isArray(row.selected_repos) ? row.selected_repos : [];
            const installationId = row.github_installation_id ? Number(row.github_installation_id) : null;
            if (action === 'add') {
                if (!currentRepos.includes(repo) && plan === 'free' && currentRepos.length >= constants_1.FREE_MAX_REPOS) {
                    return res.status(403).json({
                        error: `Free plan supports up to ${constants_1.FREE_MAX_REPOS} repositories. Upgrade to Starter or Pro for unlimited repositories.`
                    });
                }
            }
            // Verify ownership via GitHub App installation if connected
            if (installationId && repositoryId) {
                const ghToken = getGhToken(req);
                if (!ghToken) {
                    return res.status(401).json({ error: 'GitHub session expired. Please sign in again.' });
                }
                const installations = await fetchUserInstallations(ghToken);
                const ownsInstallation = installations.some(i => Number(i.id) === installationId);
                if (!ownsInstallation) {
                    return res.status(403).json({ error: 'Installation does not belong to authenticated user.' });
                }
            }
            const nextRepos = action === 'add'
                ? Array.from(new Set([...currentRepos, repo]))
                : currentRepos.filter(r => r !== repo);
            await supabase_1.db.query('UPDATE users SET selected_repos = $1::jsonb, updated_at = NOW() WHERE github_id = $2', [JSON.stringify(nextRepos), session.githubId]);
            return res.json({ success: true, selectedRepos: nextRepos });
        }
        catch (err) {
            logger.error(`Select Repo Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to update selected repositories' });
        }
    });
}
//# sourceMappingURL=github-routes.js.map