"use strict";
/**
 * Shared DB Transaction, Webhook Idempotency & Lifecycle Helpers
 *
 * Eliminates duplicated BEGIN / dup-check / INSERT / COMMIT / ROLLBACK
 * boilerplate across Razorpay and PayPal routes, and provides consistent
 * plan activation, renewal, expiry, and revenue ledgering.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.withTransaction = withTransaction;
exports.withWebhookIdempotency = withWebhookIdempotency;
exports.recordRevenueEventInTx = recordRevenueEventInTx;
exports.activatePaidPlanInTx = activatePaidPlanInTx;
exports.applyPlanExpiry = applyPlanExpiry;
const supabase_1 = require("../supabase");
const budget_1 = require("../budget");
const constants_1 = require("./constants");
async function withTransaction(fn) {
    const client = await supabase_1.db.getPool().connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    }
    catch (err) {
        await client.query('ROLLBACK');
        throw err;
    }
    finally {
        client.release();
    }
}
async function withWebhookIdempotency(eventId, provider, fn) {
    return withTransaction(async (client) => {
        // Atomic insert-or-skip using primary key / unique constraint on event_id
        const inserted = await client.query(`INSERT INTO processed_webhooks (event_id, provider)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`, [eventId, provider]);
        if (inserted.rowCount === 0) {
            return { duplicate: true };
        }
        await fn(client);
        return { duplicate: false };
    });
}
async function recordRevenueEventInTx(client, input) {
    await client.query(`INSERT INTO revenue_events
       (event_type, amount, currency, github_id, subscription_tier, provider, provider_payment_id, subscription_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (provider, provider_payment_id) WHERE provider_payment_id IS NOT NULL DO NOTHING`, [
        input.eventType,
        Math.round(Number(input.amount || 0)),
        String(input.currency || 'USD'),
        input.githubId,
        input.subscriptionTier,
        input.provider,
        input.providerPaymentId || null,
        input.subscriptionId || null,
        JSON.stringify(input.metadata || {})
    ]);
}
async function activatePaidPlanInTx(client, githubId, plan, subscriptionId, provider, amount, currency, eventId, revenueEventType = 'subscription_started', providerPaymentId) {
    const inserted = await client.query(`INSERT INTO processed_webhooks (event_id, provider)
     VALUES ($1, $2)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`, [eventId, provider]);
    if (inserted.rowCount === 0) {
        return false;
    }
    // Extend from remaining paid period if still active (prevents losing days when restarting after cancel)
    await client.query(`UPDATE users
     SET plan = $1,
         subscription_id = $2,
         subscription_provider = $3,
         subscription_status = 'active',
         cancel_at_period_end = FALSE,
         paused_at = NULL,
         last_payment_error = NULL,
         plan_started_at = CASE
           WHEN plan_expires_at IS NOT NULL AND plan_expires_at > NOW() AND plan <> 'free' THEN COALESCE(plan_started_at, NOW())
           ELSE NOW()
         END,
         plan_expires_at = GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + INTERVAL '30 days',
         billing_day = EXTRACT(DAY FROM NOW()),
         usage_limit_cap = $4,
         ai_budget_cap_usd = $5,
         queued_plan = NULL,
         updated_at = NOW()
     WHERE github_id = $6`, [plan, subscriptionId, provider, (0, constants_1.getLimitForPlan)(plan), (0, budget_1.getEffectiveBudgetCapUsd)(plan), githubId]);
    await recordRevenueEventInTx(client, {
        eventType: revenueEventType,
        amount,
        currency,
        githubId,
        subscriptionTier: plan,
        provider,
        providerPaymentId: providerPaymentId || null,
        subscriptionId,
        metadata: { provider, subscriptionId, eventId }
    });
    if (revenueEventType === 'subscription_started') {
        const refRes = await client.query(`UPDATE referrals
       SET has_purchased = TRUE, purchased_plan = $1, purchased_amount = $2
       WHERE referred_github_id = $3 AND has_purchased = FALSE
       RETURNING affiliate_id`, [plan, amount, githubId]);
        if (refRes.rowCount && refRes.rows[0]?.affiliate_id) {
            await client.query('UPDATE affiliate_users SET paid_referral_count = paid_referral_count + 1 WHERE id = $1', [refRes.rows[0].affiliate_id]);
        }
    }
    return true;
}
/**
 * Shared expiry handler used by BOTH `GET /api/auth/user` AND `verifyEligibility()`.
 * Promotes `queued_plan` if set (e.g., affiliate reward), otherwise downgrades to `free`
 * and marks `subscription_status = 'expired'`.
 */
async function applyPlanExpiry(githubId, queuedPlan, executor = supabase_1.db) {
    if (queuedPlan) {
        const nextPlan = queuedPlan;
        const cap = constants_1.PLAN_LIMITS[nextPlan] ?? constants_1.PLAN_LIMITS.free;
        const budgetCap = (0, budget_1.getEffectiveBudgetCapUsd)(nextPlan);
        const promoted = await executor.query(`UPDATE users
       SET plan = $1,
           queued_plan = NULL,
           subscription_status = 'active',
           cancel_at_period_end = FALSE,
           paused_at = NULL,
           plan_started_at = NOW(),
           plan_expires_at = NOW() + INTERVAL '30 days',
           usage_limit_cap = $2,
           ai_budget_cap_usd = $3,
           updated_at = NOW()
       WHERE github_id = $4
       RETURNING *`, [nextPlan, cap, budgetCap, githubId]);
        return promoted.rows[0];
    }
    const downgraded = await executor.query(`UPDATE users
     SET plan = 'free',
         subscription_id = NULL,
         subscription_provider = NULL,
         subscription_status = 'expired',
         cancel_at_period_end = FALSE,
         paused_at = NULL,
         usage_limit_cap = $1,
         ai_budget_cap_usd = 0,
         updated_at = NOW()
     WHERE github_id = $2
     RETURNING *`, [constants_1.PLAN_LIMITS.free, githubId]);
    return downgraded.rows[0];
}
//# sourceMappingURL=ledger.js.map