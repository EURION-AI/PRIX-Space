"use strict";
/**
 * PRIX Community Routes (Affiliate, Feedback, Visit Tracking)
 *
 * Unifies `PLAN_LIMITS` (fixes stale 150/600 bug from old affiliate/claim route).
 * Removes unauthenticated `/affiliate/generate` completely.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerCommunityRoutes = registerCommunityRoutes;
const supabase_1 = require("../supabase");
const session_1 = require("../auth/session");
const constants_1 = require("../billing/constants");
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function registerCommunityRoutes(router, logger) {
    // GET /api/affiliate/click?code=... — public referral click tracker
    router.get('/affiliate/click', async (req, res) => {
        const code = typeof req.query?.code === 'string' ? req.query.code.trim().slice(0, 32) : '';
        if (!code)
            return res.status(400).json({ error: 'Missing affiliate code' });
        try {
            const affRes = await supabase_1.db.query(`UPDATE affiliate_users
         SET click_count = click_count + 1
         WHERE affiliate_code = $1
         RETURNING id, affiliate_code`, [code]);
            if (affRes.rowCount === 0) {
                return res.status(404).json({ error: 'Affiliate code not found' });
            }
            const aff = affRes.rows[0];
            await supabase_1.db.query(`INSERT INTO daily_aggregates (date, metric_category, metric_name, total_value, count)
         VALUES (CURRENT_DATE, 'affiliate', 'clicks', 1, 1)
         ON CONFLICT (date, metric_category, metric_name)
         DO UPDATE SET total_value = daily_aggregates.total_value + 1, count = daily_aggregates.count + 1`);
            res.setHeader('Set-Cookie', (0, session_1.serializeCookie)(session_1.AFFILIATE_COOKIE_NAME, aff.affiliate_code, {
                maxAge: session_1.AFFILIATE_TTL_SECONDS,
                httpOnly: true,
                secure: (0, session_1.isProd)(),
                sameSite: 'Lax'
            }));
            return res.json({ success: true });
        }
        catch (err) {
            logger.error(`Affiliate Click Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to record referral click' });
        }
    });
    // GET /api/affiliate/stats — authenticated affiliate dashboard payload
    router.get('/affiliate/stats', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const affRes = await supabase_1.db.query('SELECT * FROM affiliate_users WHERE github_id = $1', [
                session.githubId
            ]);
            if (affRes.rowCount === 0) {
                return res.status(404).json({ error: 'Affiliate profile not found' });
            }
            const aff = affRes.rows[0];
            const refsRes = await supabase_1.db.query(`SELECT referred_username, has_purchased, purchased_plan, created_at
         FROM referrals WHERE affiliate_id = $1 ORDER BY created_at DESC LIMIT 100`, [aff.id]);
            const userRes = await supabase_1.db.query('SELECT plan, queued_plan, plan_expires_at FROM users WHERE github_id = $1', [session.githubId]);
            return res.json({
                affiliateCode: aff.affiliate_code,
                referralCount: Number(aff.referral_count || 0),
                paidReferralCount: Number(aff.paid_referral_count || 0),
                rewardClaimed: Boolean(aff.reward_claimed),
                rewardClaimedAt: aff.reward_claimed_at ? new Date(aff.reward_claimed_at).toISOString() : null,
                currentPlan: userRes.rows[0]?.plan || 'free',
                queuedPlan: userRes.rows[0]?.queued_plan || null,
                tiers: constants_1.AFFILIATE_TIERS,
                referrals: refsRes.rows
            });
        }
        catch (err) {
            logger.error(`Affiliate Stats Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to fetch affiliate stats' });
        }
    });
    // POST /api/affiliate/claim — atomic one-time reward claim using unified PLAN_LIMITS
    router.post('/affiliate/claim', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        const targetPlan = req.body?.plan;
        if (targetPlan !== 'starter' && targetPlan !== 'pro') {
            return res.status(400).json({ error: 'Invalid reward plan' });
        }
        const required = constants_1.AFFILIATE_TIERS[targetPlan].requiredReferrals;
        const client = await supabase_1.db.getPool().connect();
        try {
            await client.query('BEGIN');
            const affRes = await client.query('SELECT * FROM affiliate_users WHERE github_id = $1 FOR UPDATE', [session.githubId]);
            if (affRes.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Affiliate profile not found' });
            }
            const aff = affRes.rows[0];
            if (aff.reward_claimed) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'Reward has already been claimed on this account.' });
            }
            if (Number(aff.paid_referral_count || 0) < required) {
                await client.query('ROLLBACK');
                return res.status(403).json({
                    error: `Requires ${required} paid referrals to claim ${targetPlan} reward.`
                });
            }
            const userRes = await client.query('SELECT plan, plan_expires_at FROM users WHERE github_id = $1 FOR UPDATE', [session.githubId]);
            const currentPlan = userRes.rows[0]?.plan || 'free';
            const rank = { free: 0, starter: 1, pro: 2, pro_plus: 3, team: 4 };
            const targetRank = rank[targetPlan] ?? 0;
            const currentRank = rank[currentPlan] ?? 0;
            const cap = (0, constants_1.getLimitForPlan)(targetPlan);
            if (targetRank < currentRank) {
                await client.query('UPDATE users SET queued_plan = $1, updated_at = NOW() WHERE github_id = $2', [targetPlan, session.githubId]);
            }
            else if (targetPlan === currentPlan) {
                await client.query(`UPDATE users
           SET plan_expires_at = GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + INTERVAL '30 days',
               usage_limit_cap = $1, updated_at = NOW()
           WHERE github_id = $2`, [cap, session.githubId]);
            }
            else {
                await client.query(`UPDATE users
           SET plan = $1, subscription_provider = 'reward',
               plan_started_at = NOW(), plan_expires_at = NOW() + INTERVAL '30 days',
               usage_limit_cap = $2, updated_at = NOW()
           WHERE github_id = $3`, [targetPlan, cap, session.githubId]);
            }
            await client.query('UPDATE affiliate_users SET reward_claimed = TRUE, reward_claimed_at = NOW(), tier = $1 WHERE id = $2', [targetPlan, aff.id]);
            await client.query(`INSERT INTO revenue_events (event_type, amount, currency, github_id, subscription_tier, metadata)
         VALUES ('claim', 0, 'USD', $1, $2, $3)`, [session.githubId, targetPlan, JSON.stringify({ source: 'affiliate_reward' })]);
            await client.query('COMMIT');
            return res.json({ success: true, claimedPlan: targetPlan, usageLimitCap: cap });
        }
        catch (err) {
            await client.query('ROLLBACK');
            logger.error(`Affiliate Claim Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to claim reward' });
        }
        finally {
            client.release();
        }
    });
    // POST /api/feedback — forwards validated feedback to Discord webhook
    router.post('/feedback', async (req, res) => {
        const { name, email, rating, message } = req.body || {};
        if (!message || typeof message !== 'string' || message.trim().length < 5) {
            return res.status(400).json({ error: 'Please enter a message (min 5 characters).' });
        }
        if (email && (typeof email !== 'string' || !EMAIL_REGEX.test(email.trim()))) {
            return res.status(400).json({ error: 'Please enter a valid email address.' });
        }
        const numericRating = rating != null ? Math.min(5, Math.max(1, Number(rating) || 5)) : 5;
        const webhookUrl = process.env.DISCORD_FEEDBACK_WEBHOOK_URL;
        if (!webhookUrl) {
            return res.json({ success: true, delivered: false });
        }
        try {
            const discordRes = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    embeds: [
                        {
                            title: 'New PRIX Feedback',
                            color: 0xd4f244,
                            fields: [
                                { name: 'Name', value: String(name || 'Anonymous').slice(0, 80), inline: true },
                                { name: 'Email', value: String(email || 'Not provided').slice(0, 120), inline: true },
                                { name: 'Rating', value: `${numericRating}/5`, inline: true },
                                { name: 'Message', value: message.trim().slice(0, 1500) }
                            ],
                            timestamp: new Date().toISOString()
                        }
                    ]
                })
            });
            if (!discordRes.ok) {
                return res.status(502).json({ error: 'Failed to deliver feedback' });
            }
            return res.json({ success: true, delivered: true });
        }
        catch (err) {
            logger.error(`Feedback Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to send feedback' });
        }
    });
    // POST /api/track/visit — lightweight daily aggregate counter
    router.post('/track/visit', async (_req, res) => {
        try {
            await supabase_1.db.query(`INSERT INTO daily_aggregates (date, metric_category, metric_name, total_value, count)
         VALUES (CURRENT_DATE, 'traffic', 'visitors', 1, 1)
         ON CONFLICT (date, metric_category, metric_name)
         DO UPDATE SET total_value = daily_aggregates.total_value + 1, count = daily_aggregates.count + 1`);
            return res.json({ success: true });
        }
        catch {
            return res.json({ success: true });
        }
    });
}
//# sourceMappingURL=community.js.map