"use strict";
/**
 * PRIX Auth Routes (GitHub OAuth + Signed Session Cookies)
 *
 * Concurrency & performance design:
 *   - Zero shared mutable state — safe for unlimited simultaneous sign-ins.
 *   - Atomic `INSERT ... ON CONFLICT (github_id) DO UPDATE ... RETURNING *, (xmax = 0) AS is_new`
 *     eliminates the extra pre-SELECT round-trip AND the same-user double-tab race.
 *   - `AbortSignal.timeout()` on all GitHub OAuth HTTP calls so upstream stalls fail fast.
 */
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
exports.GH_TOKEN_COOKIE_NAME = void 0;
exports.formatUserResponse = formatUserResponse;
exports.registerAuthRoutes = registerAuthRoutes;
const crypto = __importStar(require("crypto"));
const supabase_1 = require("../supabase");
const session_1 = require("../auth/session");
const constants_1 = require("../billing/constants");
exports.GH_TOKEN_COOKIE_NAME = 'prix_gh_token';
const OAUTH_TIMEOUT_MS = 8_000;
function getAppUrl() {
    return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(/\/$/, '');
}
function getClientIp(req) {
    const fwd = req.headers?.['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.length > 0) {
        return fwd.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}
async function exchangeOAuthCode(code, clientId, clientSecret) {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
        signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    return typeof tokenData?.access_token === 'string' ? tokenData.access_token : null;
}
async function fetchGitHubProfile(accessToken) {
    const headers = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json'
    };
    const userRes = await fetch('https://api.github.com/user', {
        headers,
        signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
    });
    if (!userRes.ok)
        return null;
    const ghUser = await userRes.json();
    let email = typeof ghUser.email === 'string' ? ghUser.email : null;
    if (!email) {
        try {
            const emailsRes = await fetch('https://api.github.com/user/emails', {
                headers,
                signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
            });
            if (emailsRes.ok) {
                const emails = await emailsRes.json();
                const primary = emails.find(e => e.primary && e.verified) || emails.find(e => e.verified);
                email = primary?.email || null;
            }
        }
        catch {
            // non-fatal
        }
    }
    return {
        githubId: Number(ghUser.id),
        username: String(ghUser.login || '').substring(0, 100),
        email,
        avatarUrl: typeof ghUser.avatar_url === 'string' ? ghUser.avatar_url : null
    };
}
async function attributeReferralIfNew(incomingRef, profile, clientIp, logger) {
    try {
        const affRes = await supabase_1.db.query('SELECT id, github_id, affiliate_code FROM affiliate_users WHERE affiliate_code = $1', [incomingRef]);
        if (!affRes.rowCount || Number(affRes.rows[0].github_id) === profile.githubId)
            return;
        const aff = affRes.rows[0];
        const ipHash = process.env.IP_SALT ? (0, session_1.hashIP)(clientIp) : 'hashed_unavailable';
        const dup = await supabase_1.db.query('SELECT id FROM referrals WHERE referred_github_id = $1 OR (referred_ip_hash = $2 AND referred_ip_hash != $3)', [profile.githubId, ipHash, 'hashed_unavailable']);
        if (dup.rowCount && dup.rowCount > 0)
            return;
        const inserted = await supabase_1.db.query(`INSERT INTO referrals (id, affiliate_id, referred_github_id, referred_username, referred_ip_hash)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING
       RETURNING id`, [`ref_${crypto.randomUUID()}`, aff.id, profile.githubId, profile.username, ipHash]);
        if (inserted.rowCount === 0)
            return;
        await Promise.all([
            supabase_1.db.query('UPDATE affiliate_users SET referral_count = referral_count + 1 WHERE id = $1', [aff.id]),
            supabase_1.db.query(`INSERT INTO daily_aggregates (date, metric_category, metric_name, total_value, count)
         VALUES (CURRENT_DATE, 'affiliate', 'signups', 1, 1)
         ON CONFLICT (date, metric_category, metric_name)
         DO UPDATE SET total_value = daily_aggregates.total_value + 1, count = daily_aggregates.count + 1`)
        ]);
    }
    catch (refErr) {
        logger.error(`Referral attribution error: ${refErr.message}`);
    }
}
function formatUserResponse(row) {
    return {
        id: row.id,
        githubId: Number(row.github_id),
        username: row.username,
        email: row.email,
        avatarUrl: row.avatar_url,
        plan: row.plan || 'free',
        selectedRepos: Array.isArray(row.selected_repos) ? row.selected_repos : [],
        githubInstallationId: row.github_installation_id ? Number(row.github_installation_id) : null,
        installationStatus: row.installation_status || 'disconnected',
        prsReviewed: Number(row.prs_reviewed_total ?? row.prs_reviewed ?? 0),
        subscriptionId: row.subscription_id || null,
        subscriptionProvider: row.subscription_provider || null,
        subscriptionStatus: row.subscription_status || 'none',
        cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
        pausedAt: row.paused_at ? new Date(row.paused_at).toISOString() : null,
        lastPaymentError: row.last_payment_error || null,
        queuedPlan: row.queued_plan || null,
        planStartedAt: row.plan_started_at ? new Date(row.plan_started_at).toISOString() : null,
        planExpiresAt: row.plan_expires_at ? new Date(row.plan_expires_at).toISOString() : null,
        billingDay: Number(row.billing_day || 1),
        usageLimitCap: row.usage_limit_cap != null ? Number(row.usage_limit_cap) : constants_1.PLAN_LIMITS.free,
        aiBudgetCapUsd: row.ai_budget_cap_usd != null ? Number(row.ai_budget_cap_usd) : 0,
        aiSpendUsd: row.ai_spend_usd != null ? Number(row.ai_spend_usd) : 0,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
    };
}
function registerAuthRoutes(router, logger) {
    // GET /api/auth/github — returns GitHub OAuth authorization URL + sets state cookie
    router.get('/auth/github', (req, res) => {
        const clientId = process.env.GITHUB_CLIENT_ID;
        if (!clientId) {
            return res.status(500).json({ error: 'GitHub OAuth is not configured.' });
        }
        const state = (0, session_1.generateOAuthState)();
        const redirectUri = process.env.GITHUB_REDIRECT_URI || `${getAppUrl()}/api/auth/callback`;
        const url = new URL('https://github.com/login/oauth/authorize');
        url.searchParams.set('client_id', clientId);
        url.searchParams.set('redirect_uri', redirectUri);
        url.searchParams.set('scope', 'read:user user:email repo');
        url.searchParams.set('state', state);
        res.setHeader('Set-Cookie', (0, session_1.serializeCookie)(session_1.OAUTH_STATE_COOKIE_NAME, state, {
            maxAge: session_1.OAUTH_STATE_TTL_SECONDS,
            httpOnly: true,
            secure: (0, session_1.isProd)(),
            sameSite: 'Lax'
        }));
        if (req.query?.redirect === '1') {
            return res.redirect(url.toString());
        }
        return res.json({ url: url.toString() });
    });
    // GET /api/auth/callback — validates state, exchanges code, sets signed session
    router.get('/auth/callback', async (req, res) => {
        const appUrl = getAppUrl();
        const clearStateCookie = (0, session_1.serializeCookie)(session_1.OAUTH_STATE_COOKIE_NAME, '', {
            maxAge: 0,
            httpOnly: true,
            secure: (0, session_1.isProd)(),
            sameSite: 'Lax'
        });
        try {
            const { code, state, error } = req.query || {};
            if (error || !code || typeof code !== 'string') {
                res.setHeader('Set-Cookie', clearStateCookie);
                return res.redirect(`${appUrl}/login?error=oauth_cancelled`);
            }
            const cookies = (0, session_1.parseCookies)(req.headers?.cookie);
            const storedState = cookies[session_1.OAUTH_STATE_COOKIE_NAME];
            if (!storedState || typeof state !== 'string' || !(0, session_1.timingSafeCompare)(storedState, state)) {
                res.setHeader('Set-Cookie', clearStateCookie);
                return res.redirect(`${appUrl}/login?error=invalid_state`);
            }
            const clientId = process.env.GITHUB_CLIENT_ID;
            const clientSecret = process.env.GITHUB_CLIENT_SECRET;
            if (!clientId || !clientSecret) {
                return res.redirect(`${appUrl}/login?error=server_config`);
            }
            const accessToken = await exchangeOAuthCode(code, clientId, clientSecret);
            if (!accessToken) {
                res.setHeader('Set-Cookie', clearStateCookie);
                return res.redirect(`${appUrl}/login?error=token_exchange_failed`);
            }
            const profile = await fetchGitHubProfile(accessToken);
            if (!profile || !Number.isFinite(profile.githubId) || profile.githubId <= 0) {
                res.setHeader('Set-Cookie', clearStateCookie);
                return res.redirect(`${appUrl}/login?error=github_user_failed`);
            }
            // Single atomic upsert: `(xmax = 0)` accurately detects true INSERT vs UPDATE
            // even if the same user double-clicks or completes OAuth in two tabs simultaneously.
            const candidateUserId = `user_${Date.now()}_${profile.githubId}_${crypto.randomUUID().split('-')[0]}`;
            const upserted = await supabase_1.db.query(`INSERT INTO users (id, github_id, username, email, avatar_url)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (github_id) DO UPDATE SET
           username = EXCLUDED.username,
           email = COALESCE(EXCLUDED.email, users.email),
           avatar_url = EXCLUDED.avatar_url,
           updated_at = NOW()
         RETURNING *, (xmax = 0) AS is_new`, [candidateUserId, profile.githubId, profile.username, profile.email, profile.avatarUrl]);
            const userRow = upserted.rows[0];
            const isNewUser = userRow.is_new === true;
            // Ensure affiliate row exists in parallel with referral attribution check
            const affCode = (0, session_1.generateAffiliateCode)(profile.username);
            const affUpsertPromise = supabase_1.db.query(`INSERT INTO affiliate_users (id, github_id, username, affiliate_code)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (github_id) DO NOTHING`, [`aff_${profile.githubId}_${crypto.randomUUID().split('-')[0]}`, profile.githubId, profile.username, affCode]);
            const incomingRef = cookies[session_1.AFFILIATE_COOKIE_NAME];
            let refMessage = '';
            if (incomingRef && isNewUser) {
                await Promise.all([
                    affUpsertPromise,
                    attributeReferralIfNew(incomingRef, profile, getClientIp(req), logger)
                ]);
            }
            else {
                await affUpsertPromise;
                if (incomingRef && !isNewUser) {
                    refMessage = '&message=account_exists_no_referral';
                }
            }
            const sessionToken = (0, session_1.signSessionToken)({ githubId: profile.githubId, username: profile.username });
            const encryptedGhToken = (0, session_1.encryptSecretCookie)(accessToken);
            const hasInstall = Boolean(userRow.github_installation_id && userRow.installation_status === 'connected');
            const appName = process.env.GITHUB_APP_NAME || 'prix-ai-automation';
            const setCookies = [
                clearStateCookie,
                (0, session_1.serializeCookie)(session_1.SESSION_COOKIE_NAME, sessionToken, {
                    maxAge: session_1.SESSION_TTL_SECONDS,
                    httpOnly: true,
                    secure: (0, session_1.isProd)(),
                    sameSite: 'Lax'
                }),
                (0, session_1.serializeCookie)(exports.GH_TOKEN_COOKIE_NAME, encryptedGhToken, {
                    maxAge: session_1.SESSION_TTL_SECONDS,
                    httpOnly: true,
                    secure: (0, session_1.isProd)(),
                    sameSite: 'Lax'
                })
            ];
            if (incomingRef) {
                setCookies.push((0, session_1.serializeCookie)(session_1.AFFILIATE_COOKIE_NAME, '', {
                    maxAge: 0,
                    httpOnly: true,
                    secure: (0, session_1.isProd)(),
                    sameSite: 'Lax'
                }));
            }
            res.setHeader('Set-Cookie', setCookies);
            const target = hasInstall
                ? `${appUrl}/dashboard${refMessage ? '?' + refMessage.slice(1) : ''}`
                : `${appUrl}/dashboard?pending_install=true&app=${encodeURIComponent(appName)}${refMessage}`;
            return res.redirect((0, constants_1.validateRedirectUrl)(target, `${appUrl}/dashboard`));
        }
        catch (err) {
            logger.error(`Auth Callback Error: ${err.message}`);
            res.setHeader('Set-Cookie', clearStateCookie);
            return res.redirect(`${appUrl}/login?error=callback_error`);
        }
    });
    // POST /api/auth/test-login — STRICTLY PREVIEW/STAGING ONLY (disabled unless ALLOW_TEST_LOGIN=true)
    router.post('/auth/test-login', async (_req, res) => {
        const appUrl = getAppUrl().toLowerCase();
        const isProductionDomain = appUrl.includes('prixai.xyz');
        if (process.env.ALLOW_TEST_LOGIN !== 'true' || isProductionDomain) {
            return res.status(404).json({ error: 'Not found' });
        }
        try {
            const testGithubId = 900000001;
            const testUsername = 'prix-test-user';
            const testUserId = `gh_${testGithubId}`;
            const upsertRes = await supabase_1.db.query(`INSERT INTO users (id, github_id, username, email, avatar_url, plan, selected_repos, installation_status)
         VALUES ($1, $2, $3, $4, $5, 'free', '[]'::jsonb, 'disconnected')
         ON CONFLICT (github_id) DO UPDATE SET username = EXCLUDED.username, updated_at = NOW()
         RETURNING *`, [testUserId, testGithubId, testUsername, 'test@preview.prixai.local', 'https://avatars.githubusercontent.com/u/9919?v=4']);
            await supabase_1.db.query(`INSERT INTO user_consumption (github_id)
         VALUES ($1)
         ON CONFLICT (github_id) DO NOTHING`, [testGithubId]);
            const sessionToken = (0, session_1.signSessionToken)({ githubId: testGithubId, username: testUsername });
            res.setHeader('Set-Cookie', (0, session_1.serializeCookie)(session_1.SESSION_COOKIE_NAME, sessionToken, {
                maxAge: session_1.SESSION_TTL_SECONDS,
                httpOnly: true,
                secure: (0, session_1.isProd)(),
                sameSite: 'Lax'
            }));
            return res.json({ success: true, user: formatUserResponse(upsertRes.rows[0]) });
        }
        catch (err) {
            logger.error(`Test Login Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to sign in as test user' });
        }
    });
    // POST /api/auth/logout
    router.post('/auth/logout', (_req, res) => {
        const expired = { maxAge: 0, httpOnly: true, secure: (0, session_1.isProd)(), sameSite: 'Lax' };
        res.setHeader('Set-Cookie', [
            (0, session_1.serializeCookie)(session_1.SESSION_COOKIE_NAME, '', expired),
            (0, session_1.serializeCookie)(exports.GH_TOKEN_COOKIE_NAME, '', expired),
            (0, session_1.serializeCookie)(session_1.OAUTH_STATE_COOKIE_NAME, '', expired)
        ]);
        return res.json({ success: true });
    });
    // GET /api/auth/user — reads verified session cookie + fresh DB state
    router.get('/auth/user', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session) {
            return res.status(401).json({ authenticated: false, user: null });
        }
        try {
            const result = await supabase_1.db.query(`SELECT u.*, c.prs_reviewed_total, c.ai_spend_usd
         FROM users u
         LEFT JOIN user_consumption c ON c.github_id = u.github_id
         WHERE u.github_id = $1`, [session.githubId]);
            if (result.rowCount === 0) {
                return res.status(401).json({ authenticated: false, user: null });
            }
            let row = result.rows[0];
            // Opportunistic plan expiry / queued_plan promotion
            if (row.plan_expires_at && new Date(row.plan_expires_at) <= new Date() && row.plan !== 'free') {
                if (row.queued_plan) {
                    const nextPlan = row.queued_plan;
                    const cap = constants_1.PLAN_LIMITS[nextPlan] ?? constants_1.PLAN_LIMITS.free;
                    const promoted = await supabase_1.db.query(`UPDATE users
             SET plan = $1, queued_plan = NULL, subscription_status = 'active',
                 cancel_at_period_end = FALSE, paused_at = NULL,
                 plan_started_at = NOW(),
                 plan_expires_at = NOW() + INTERVAL '30 days',
                 usage_limit_cap = $2, updated_at = NOW()
             WHERE github_id = $3
             RETURNING *`, [nextPlan, cap, session.githubId]);
                    row = promoted.rows[0];
                }
                else {
                    const downgraded = await supabase_1.db.query(`UPDATE users
             SET plan = 'free', subscription_id = NULL, subscription_provider = NULL,
                 subscription_status = 'expired', cancel_at_period_end = FALSE, paused_at = NULL,
                 usage_limit_cap = $1, ai_budget_cap_usd = 0, updated_at = NOW()
             WHERE github_id = $2
             RETURNING *`, [constants_1.PLAN_LIMITS.free, session.githubId]);
                    row = downgraded.rows[0];
                }
            }
            return res.json({ authenticated: true, user: formatUserResponse(row) });
        }
        catch (err) {
            logger.error(`Auth User Error: ${err.message}`);
            return res.status(500).json({ error: 'Internal Server Error' });
        }
    });
}
//# sourceMappingURL=auth.js.map