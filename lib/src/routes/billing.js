"use strict";
/**
 * PRIX Hardened Billing Routes (Razorpay + PayPal + One-Time Upgrades)
 *
 * Modularized across:
 *   - `src/billing/razorpay.ts`  (REST client + plan cache + timeout)
 *   - `src/billing/paypal.ts`    (REST client + single-flight token cache + plan cache)
 *   - `src/billing/ledger.ts`    (transactions + atomic webhook idempotency + plan activation)
 *   - `src/billing/security.ts`  (constant-time HMAC + ownership/plan/upgrade guards)
 *
 * Lifecycle spec: `docs/billing-cases.md`
 * Webhook config: `docs/billing-config.md`
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerBillingRoutes = registerBillingRoutes;
const supabase_1 = require("../supabase");
const session_1 = require("../auth/session");
const budget_1 = require("../budget");
const constants_1 = require("../billing/constants");
const security_1 = require("../billing/security");
const razorpay_1 = require("../billing/razorpay");
const paypal_1 = require("../billing/paypal");
const ledger_1 = require("../billing/ledger");
function getAppUrl() {
    return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(/\/$/, '');
}
function parseJsonSafe(raw) {
    if (typeof raw !== 'string' || !raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    }
    catch {
        return {};
    }
}
function shortError(val, fallback = 'payment_failed') {
    const s = String(val || fallback).trim();
    return s.length > 180 ? s.slice(0, 180) : s;
}
async function assertCanStartCheckout(githubId) {
    const existing = await supabase_1.db.query('SELECT subscription_id, subscription_status, plan_expires_at FROM users WHERE github_id = $1', [githubId]);
    const row = existing.rows?.[0];
    if (row && (0, constants_1.isBlockingActiveSubscription)(row)) {
        return {
            ok: false,
            error: 'You already have an active subscription. Please cancel or manage it before starting a new one.'
        };
    }
    return { ok: true };
}
function registerBillingRoutes(router, logger) {
    // ─── RAZORPAY CHECKOUT ─────────────────────────────────────
    router.post('/razorpay/checkout', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { plan, region } = req.body || {};
            if (!(0, constants_1.isValidPaidPlan)(plan) || !(0, constants_1.isValidRegion)(region)) {
                return res.status(400).json({ error: 'Invalid plan or region' });
            }
            const guard = await assertCanStartCheckout(session.githubId);
            if (!guard.ok)
                return res.status(409).json({ error: guard.error });
            const planId = await (0, razorpay_1.getOrCreateRazorpayPlan)(plan, region);
            const subscription = await (0, razorpay_1.razorpayFetch)('/subscriptions', 'POST', {
                plan_id: planId,
                total_count: 120,
                quantity: 1,
                customer_notify: 1,
                notes: { userId: String(session.githubId), plan, region }
            });
            return res.json({
                success: true,
                subscriptionId: subscription.id,
                keyId: process.env.RAZORPAY_KEY_ID,
                plan,
                region
            });
        }
        catch (err) {
            logger.error(`Razorpay Checkout Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to initialize Razorpay checkout' });
        }
    });
    // ─── RAZORPAY VERIFY SUBSCRIPTION ──────────────────────────
    router.post('/razorpay/verify-payment', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { razorpay_payment_id, razorpay_subscription_id, razorpay_signature, plan, region } = req.body || {};
            if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
                return res.status(400).json({ error: 'Missing payment verification fields' });
            }
            if (!(0, constants_1.isValidPaidPlan)(plan) || !(0, constants_1.isValidRegion)(region)) {
                return res.status(400).json({ error: 'Invalid plan or region' });
            }
            const secret = process.env.RAZORPAY_KEY_SECRET || '';
            if (!(0, security_1.verifyRazorpayPaymentSignature)(razorpay_payment_id, razorpay_subscription_id, razorpay_signature, secret)) {
                return res.status(400).json({ error: 'Invalid payment signature' });
            }
            const sub = await (0, razorpay_1.razorpayFetch)(`/subscriptions/${encodeURIComponent(razorpay_subscription_id)}`, 'GET');
            const ownerCheck = (0, security_1.assertSubscriptionOwnership)(sub?.notes?.userId, session.githubId);
            if (!ownerCheck.ok)
                return res.status(403).json({ error: ownerCheck.reason });
            const planRow = await supabase_1.db.query('SELECT razorpay_plan_id, amount, currency FROM razorpay_plans WHERE internal_plan_id = $1', [`${plan}_${region}`]);
            const planCheck = (0, security_1.assertPlanMatches)(planRow.rows[0]?.razorpay_plan_id, sub?.plan_id);
            if (!planCheck.ok)
                return res.status(400).json({ error: planCheck.reason });
            // Unified key matches webhook `subscription.charged` to prevent double-count & +60 days
            const eventId = `rzp_pay_${razorpay_payment_id}`;
            await (0, ledger_1.withTransaction)(client => (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, plan, razorpay_subscription_id, 'razorpay', Number(planRow.rows[0].amount || 0), String(planRow.rows[0].currency || 'INR'), eventId, 'subscription_started', String(razorpay_payment_id)));
            return res.json({ success: true, plan });
        }
        catch (err) {
            logger.error(`Razorpay Verify Error: ${err.message}`);
            return res.status(500).json({ error: 'Payment verification failed' });
        }
    });
    // ─── RAZORPAY VERIFY ONE-TIME UPGRADE ──────────────────────
    router.post('/razorpay/verify-upgrade', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
            if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
                return res.status(400).json({ error: 'Missing upgrade verification fields' });
            }
            const secret = process.env.RAZORPAY_KEY_SECRET || '';
            if (!(0, security_1.verifyRazorpayOrderPaymentSignature)(razorpay_order_id, razorpay_payment_id, razorpay_signature, secret)) {
                return res.status(400).json({ error: 'Invalid upgrade signature' });
            }
            const order = await (0, razorpay_1.razorpayFetch)(`/orders/${encodeURIComponent(razorpay_order_id)}`, 'GET');
            const ownerCheck = (0, security_1.assertSubscriptionOwnership)(order?.notes?.userId, session.githubId);
            if (!ownerCheck.ok)
                return res.status(403).json({ error: ownerCheck.reason });
            if (order?.notes?.upgrade !== 'starter_to_pro') {
                return res.status(400).json({ error: 'Order is not a valid Starter to Pro upgrade' });
            }
            const eventId = `rzp_upgrade_${razorpay_payment_id}`;
            await (0, ledger_1.withTransaction)(async (client) => {
                const userRes = await client.query('SELECT subscription_id FROM users WHERE github_id = $1 FOR UPDATE', [session.githubId]);
                const existingSubId = userRes.rows[0]?.subscription_id || razorpay_order_id;
                await (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, 'pro', existingSubId, 'razorpay', Number(order.amount || 0), String(order.currency || 'INR'), eventId, 'subscription_upgraded', String(razorpay_payment_id));
            });
            return res.json({ success: true, plan: 'pro' });
        }
        catch (err) {
            logger.error(`Razorpay Verify Upgrade Error: ${err.message}`);
            return res.status(500).json({ error: 'Upgrade verification failed' });
        }
    });
    // ─── RAZORPAY PAUSE / RESUME / CANCEL ──────────────────────
    router.post('/razorpay/pause-subscription', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const userRes = await supabase_1.db.query('SELECT subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            const subId = userRes.rows[0]?.subscription_id;
            if (!subId || userRes.rows[0]?.subscription_provider !== 'razorpay') {
                return res.status(400).json({ error: 'No active Razorpay subscription found' });
            }
            await (0, razorpay_1.razorpayFetch)(`/subscriptions/${encodeURIComponent(subId)}/pause`, 'POST', {
                pause_at: 'now'
            });
            await supabase_1.db.query(`UPDATE users
         SET subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2`, [session.githubId, subId]);
            return res.json({ success: true, status: 'paused' });
        }
        catch (err) {
            logger.error(`Razorpay Pause Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to pause subscription' });
        }
    });
    router.post('/razorpay/resume-subscription', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const userRes = await supabase_1.db.query('SELECT subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            const subId = userRes.rows[0]?.subscription_id;
            if (!subId || userRes.rows[0]?.subscription_provider !== 'razorpay') {
                return res.status(400).json({ error: 'No paused Razorpay subscription found' });
            }
            await (0, razorpay_1.razorpayFetch)(`/subscriptions/${encodeURIComponent(subId)}/resume`, 'POST', {
                resume_at: 'now'
            });
            await supabase_1.db.query(`UPDATE users
         SET subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2`, [session.githubId, subId]);
            return res.json({ success: true, status: 'active' });
        }
        catch (err) {
            logger.error(`Razorpay Resume Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to resume subscription' });
        }
    });
    router.post('/razorpay/cancel-subscription', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const userRes = await supabase_1.db.query('SELECT subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            const subId = userRes.rows[0]?.subscription_id;
            if (!subId || userRes.rows[0]?.subscription_provider !== 'razorpay') {
                return res.status(400).json({ error: 'No active Razorpay subscription found' });
            }
            await (0, razorpay_1.razorpayFetch)(`/subscriptions/${encodeURIComponent(subId)}/cancel`, 'POST', {
                cancel_at_cycle_end: 1
            });
            // Keep subscription_id & provider intact so late webhooks match & support can trace it
            await supabase_1.db.query(`UPDATE users
         SET subscription_status = 'cancel_at_period_end', cancel_at_period_end = TRUE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2`, [session.githubId, subId]);
            return res.json({ success: true, status: 'cancel_at_period_end' });
        }
        catch (err) {
            logger.error(`Razorpay Cancel Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to cancel subscription' });
        }
    });
    // ─── RAZORPAY WEBHOOK ──────────────────────────────────────
    router.post('/razorpay/webhook', async (req, res) => {
        const secret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
        const signature = req.headers?.['x-razorpay-signature'] || '';
        const rawBody = req.rawBody || JSON.stringify(req.body || {});
        if (!(0, security_1.verifyRazorpayWebhookSignature)(rawBody, signature, secret)) {
            return res.status(401).json({ error: 'Invalid webhook signature' });
        }
        const event = req.body || {};
        const eventType = String(event.event || '');
        const subEntity = event?.payload?.subscription?.entity;
        const payEntity = event?.payload?.payment?.entity;
        const refundEntity = event?.payload?.refund?.entity;
        const disputeEntity = event?.payload?.dispute?.entity;
        const subId = subEntity?.id || null;
        const paymentId = payEntity?.id || refundEntity?.payment_id || disputeEntity?.payment_id || null;
        const entityId = refundEntity?.id || disputeEntity?.id || paymentId || subId || '';
        if (!entityId) {
            return res.json({ received: true });
        }
        try {
            // Unified idempotency key for `subscription.charged` matches `/razorpay/verify-payment`
            const eventId = eventType === 'subscription.charged' && paymentId
                ? `rzp_pay_${paymentId}`
                : eventType.startsWith('refund.') && refundEntity?.id
                    ? `rzp_refund_${refundEntity.id}`
                    : `rzp_${entityId}_${eventType}`;
            const { duplicate } = await (0, ledger_1.withWebhookIdempotency)(eventId, 'razorpay', async (client) => {
                // Resolve githubId from notes, or fallback to subscription_id lookup
                let githubId = Number(subEntity?.notes?.userId || payEntity?.notes?.userId || 0);
                if ((!Number.isFinite(githubId) || githubId <= 0) && subId) {
                    const lookup = await client.query('SELECT github_id FROM users WHERE subscription_id = $1', [subId]);
                    githubId = Number(lookup.rows?.[0]?.github_id || 0);
                }
                if (!Number.isFinite(githubId) || githubId <= 0)
                    return;
                if (eventType === 'subscription.authenticated') {
                    await client.query(`UPDATE users
             SET subscription_status = 'pending', updated_at = NOW()
             WHERE github_id = $1 AND subscription_status IN ('none', 'expired', 'cancelled', 'halted')`, [githubId]);
                }
                else if (eventType === 'subscription.activated') {
                    await client.query(`UPDATE users
             SET subscription_status = 'active', cancel_at_period_end = FALSE, paused_at = NULL,
                 last_payment_error = NULL, updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'subscription.charged') {
                    // Lock row to safely preserve higher tier (e.g., Starter -> Pro one-time upgrade)
                    const userRes = await client.query('SELECT plan, plan_expires_at, subscription_id FROM users WHERE github_id = $1 FOR UPDATE', [githubId]);
                    const row = userRes.rows?.[0];
                    const rawPlan = subEntity?.notes?.plan;
                    const webhookPlan = (0, constants_1.isValidPaidPlan)(rawPlan) ? rawPlan : 'starter';
                    const stillPaid = row?.plan_expires_at && new Date(row.plan_expires_at).getTime() > Date.now();
                    const effectivePlan = stillPaid ? (0, constants_1.getHigherPlan)(row?.plan || 'free', webhookPlan) : webhookPlan;
                    await client.query(`UPDATE users
             SET plan = $1,
                 subscription_id = COALESCE($2, subscription_id),
                 subscription_provider = 'razorpay',
                 subscription_status = 'active',
                 cancel_at_period_end = FALSE,
                 paused_at = NULL,
                 last_payment_error = NULL,
                 plan_expires_at = GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + INTERVAL '30 days',
                 usage_limit_cap = $3,
                 ai_budget_cap_usd = $4,
                 updated_at = NOW()
             WHERE github_id = $5`, [effectivePlan, subId, (0, constants_1.getLimitForPlan)(effectivePlan), (0, budget_1.getEffectiveBudgetCapUsd)(effectivePlan), githubId]);
                    await (0, ledger_1.recordRevenueEventInTx)(client, {
                        eventType: 'subscription_renewed',
                        amount: Number(payEntity?.amount || 0),
                        currency: String(payEntity?.currency || 'INR'),
                        githubId,
                        subscriptionTier: effectivePlan,
                        provider: 'razorpay',
                        providerPaymentId: paymentId,
                        subscriptionId: subId,
                        metadata: { eventId, eventType }
                    });
                }
                else if (eventType === 'subscription.paused') {
                    await client.query(`UPDATE users
             SET subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'subscription.resumed') {
                    await client.query(`UPDATE users
             SET subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE, updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'subscription.pending') {
                    await client.query(`UPDATE users
             SET subscription_status = 'past_due', updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'subscription.halted') {
                    await client.query(`UPDATE users
             SET subscription_status = 'halted', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'subscription.cancelled' || eventType === 'subscription.completed') {
                    await client.query(`UPDATE users
             SET subscription_status = 'cancelled', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'payment.failed') {
                    const reason = shortError(payEntity?.error_description || payEntity?.error_reason, 'payment_failed');
                    await client.query(`UPDATE users
             SET subscription_status = CASE WHEN subscription_status IN ('active', 'pending') THEN 'past_due' ELSE subscription_status END,
                 last_payment_error = $2,
                 updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $3)`, [githubId, reason, subId]);
                    await (0, ledger_1.recordRevenueEventInTx)(client, {
                        eventType: 'payment_failed',
                        amount: 0,
                        currency: String(payEntity?.currency || 'INR'),
                        githubId,
                        subscriptionTier: subEntity?.notes?.plan || null,
                        provider: 'razorpay',
                        providerPaymentId: paymentId ? `fail_${paymentId}` : null,
                        subscriptionId: subId,
                        metadata: { eventId, reason, attemptedAmount: Number(payEntity?.amount || 0) }
                    });
                }
                else if (eventType === 'refund.created' || eventType === 'refund.processed') {
                    const refundId = refundEntity?.id || entityId;
                    await (0, ledger_1.recordRevenueEventInTx)(client, {
                        eventType: 'refund_issued',
                        amount: -Math.abs(Number(refundEntity?.amount || 0)),
                        currency: String(refundEntity?.currency || payEntity?.currency || 'INR'),
                        githubId,
                        subscriptionTier: null,
                        provider: 'razorpay',
                        providerPaymentId: `refund_${refundId}`,
                        subscriptionId: subId,
                        metadata: { eventId, eventType, paymentId }
                    });
                }
                else if (eventType === 'payment.dispute.created') {
                    await client.query(`UPDATE users SET last_payment_error = 'dispute_opened', updated_at = NOW() WHERE github_id = $1`, [githubId]);
                    await (0, ledger_1.recordRevenueEventInTx)(client, {
                        eventType: 'chargeback_received',
                        amount: -Math.abs(Number(disputeEntity?.amount || 0)),
                        currency: String(disputeEntity?.currency || 'INR'),
                        githubId,
                        subscriptionTier: null,
                        provider: 'razorpay',
                        providerPaymentId: `dispute_${disputeEntity?.id || entityId}`,
                        subscriptionId: subId,
                        metadata: { eventId, eventType, paymentId }
                    });
                }
            });
            return res.json({ received: true, ...(duplicate ? { duplicate: true } : {}) });
        }
        catch (err) {
            logger.error(`Razorpay Webhook Error: ${err.message}`);
            return res.status(500).json({ error: 'Webhook processing failed' });
        }
    });
    // ─── PAYPAL CHECKOUT ───────────────────────────────────────
    router.post('/paypal/checkout', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { plan, region, returnUrl, cancelUrl } = req.body || {};
            if (!(0, constants_1.isValidPaidPlan)(plan) || !(0, constants_1.isValidRegion)(region)) {
                return res.status(400).json({ error: 'Invalid plan or region' });
            }
            const guard = await assertCanStartCheckout(session.githubId);
            if (!guard.ok)
                return res.status(409).json({ error: guard.error });
            const appUrl = getAppUrl();
            const safeReturn = (0, constants_1.validateRedirectUrl)(returnUrl, `${appUrl}/checkout/success?plan=${plan}&region=${region}`);
            const safeCancel = (0, constants_1.validateRedirectUrl)(cancelUrl, `${appUrl}/checkout/cancel`);
            const planId = await (0, paypal_1.getOrCreatePayPalPlan)(plan, region);
            const { ok, data: subData } = await (0, paypal_1.paypalFetch)('/v1/billing/subscriptions', 'POST', {
                plan_id: planId,
                custom_id: JSON.stringify({ userId: session.githubId, plan, region }),
                application_context: {
                    brand_name: 'PRIX AI',
                    user_action: 'SUBSCRIBE_NOW',
                    return_url: safeReturn,
                    cancel_url: safeCancel
                }
            });
            const approvalLink = (subData?.links || []).find((l) => l.rel === 'approve')?.href;
            if (!ok || !subData?.id || !approvalLink) {
                return res.status(500).json({ error: 'Failed to create PayPal subscription' });
            }
            return res.json({ success: true, subscriptionId: subData.id, approvalUrl: approvalLink });
        }
        catch (err) {
            logger.error(`PayPal Checkout Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to initialize PayPal checkout' });
        }
    });
    // ─── PAYPAL VERIFY SUBSCRIPTION ────────────────────────────
    router.post('/paypal/verify-payment', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { subscription_id, plan, region } = req.body || {};
            if (!subscription_id || typeof subscription_id !== 'string') {
                return res.status(400).json({ error: 'Missing subscription_id' });
            }
            if (!(0, constants_1.isValidPaidPlan)(plan) || !(0, constants_1.isValidRegion)(region)) {
                return res.status(400).json({ error: 'Invalid plan or region' });
            }
            const { ok, data: sub } = await (0, paypal_1.paypalFetch)(`/v1/billing/subscriptions/${encodeURIComponent(subscription_id)}`, 'GET');
            if (!ok)
                return res.status(400).json({ error: 'Failed to fetch PayPal subscription' });
            if (sub.status !== 'ACTIVE' && sub.status !== 'APPROVED') {
                return res.status(400).json({ error: `Subscription is not active (${sub.status})` });
            }
            const customMeta = parseJsonSafe(sub.custom_id);
            const ownerCheck = (0, security_1.assertSubscriptionOwnership)(customMeta.userId, session.githubId);
            if (!ownerCheck.ok)
                return res.status(403).json({ error: ownerCheck.reason });
            const effectiveRegion = region === 'IN' ? 'US' : region;
            const planRow = await supabase_1.db.query('SELECT paypal_plan_id, amount, currency FROM paypal_plans WHERE internal_plan_id = $1', [`${plan}_paypal_${effectiveRegion}`]);
            const planCheck = (0, security_1.assertPlanMatches)(planRow.rows[0]?.paypal_plan_id, sub.plan_id);
            if (!planCheck.ok)
                return res.status(400).json({ error: planCheck.reason });
            const eventId = `pp_verify_${subscription_id}`;
            await (0, ledger_1.withTransaction)(client => (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, plan, subscription_id, 'paypal', Number(planRow.rows[0].amount || 0), String(planRow.rows[0].currency || 'USD'), eventId, 'subscription_started', subscription_id));
            return res.json({ success: true, plan });
        }
        catch (err) {
            logger.error(`PayPal Verify Error: ${err.message}`);
            return res.status(500).json({ error: 'PayPal verification failed' });
        }
    });
    // ─── PAYPAL CAPTURE ONE-TIME UPGRADE ───────────────────────
    router.post('/paypal/capture-upgrade', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { orderId } = req.body || {};
            if (!orderId || typeof orderId !== 'string') {
                return res.status(400).json({ error: 'Missing orderId' });
            }
            // Inspect order BEFORE capturing to verify owner & upgrade intent
            const { ok: getOk, data: order } = await (0, paypal_1.paypalFetch)(`/v2/checkout/orders/${encodeURIComponent(orderId)}`, 'GET');
            if (!getOk)
                return res.status(400).json({ error: 'PayPal upgrade order not found' });
            const unit = order?.purchase_units?.[0];
            const meta = parseJsonSafe(unit?.custom_id);
            const ownerCheck = (0, security_1.assertSubscriptionOwnership)(meta.userId, session.githubId);
            if (!ownerCheck.ok)
                return res.status(403).json({ error: ownerCheck.reason });
            if (meta.upgrade !== 'starter_to_pro') {
                return res.status(400).json({ error: 'Order is not a valid Starter to Pro upgrade' });
            }
            let captureData = order;
            if (order.status !== 'COMPLETED') {
                const cap = await (0, paypal_1.paypalFetch)(`/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, 'POST', {});
                if (!cap.ok || cap.data?.status !== 'COMPLETED') {
                    return res.status(400).json({ error: 'Failed to capture PayPal upgrade payment' });
                }
                captureData = cap.data;
            }
            const capAmountObj = captureData?.purchase_units?.[0]?.payments?.captures?.[0]?.amount || unit?.amount;
            const amountCents = Math.round(Number(capAmountObj?.value || 0) * 100);
            const currency = String(capAmountObj?.currency_code || 'USD');
            const eventId = `pp_upgrade_${orderId}`;
            await (0, ledger_1.withTransaction)(async (client) => {
                const userRes = await client.query('SELECT subscription_id FROM users WHERE github_id = $1 FOR UPDATE', [session.githubId]);
                const existingSubId = userRes.rows[0]?.subscription_id || orderId;
                await (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, 'pro', existingSubId, 'paypal', amountCents, currency, eventId, 'subscription_upgraded', orderId);
            });
            return res.json({ success: true, plan: 'pro' });
        }
        catch (err) {
            logger.error(`PayPal Capture Upgrade Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to complete PayPal upgrade' });
        }
    });
    // ─── PAYPAL SUSPEND / ACTIVATE / CANCEL ────────────────────
    router.post('/paypal/suspend-subscription', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const userRes = await supabase_1.db.query('SELECT subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            const subId = userRes.rows[0]?.subscription_id;
            if (!subId || userRes.rows[0]?.subscription_provider !== 'paypal') {
                return res.status(400).json({ error: 'No active PayPal subscription found' });
            }
            const { ok, status } = await (0, paypal_1.paypalFetch)(`/v1/billing/subscriptions/${encodeURIComponent(subId)}/suspend`, 'POST', { reason: 'User requested pause' });
            if (!ok && status !== 204) {
                return res.status(500).json({ error: 'Failed to suspend PayPal subscription' });
            }
            await supabase_1.db.query(`UPDATE users
         SET subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2`, [session.githubId, subId]);
            return res.json({ success: true, status: 'paused' });
        }
        catch (err) {
            logger.error(`PayPal Suspend Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to pause subscription' });
        }
    });
    router.post('/paypal/activate-subscription', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const userRes = await supabase_1.db.query('SELECT subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            const subId = userRes.rows[0]?.subscription_id;
            if (!subId || userRes.rows[0]?.subscription_provider !== 'paypal') {
                return res.status(400).json({ error: 'No paused PayPal subscription found' });
            }
            const { ok, status } = await (0, paypal_1.paypalFetch)(`/v1/billing/subscriptions/${encodeURIComponent(subId)}/activate`, 'POST', { reason: 'User requested resume' });
            if (!ok && status !== 204) {
                return res.status(500).json({ error: 'Failed to reactivate PayPal subscription' });
            }
            await supabase_1.db.query(`UPDATE users
         SET subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2`, [session.githubId, subId]);
            return res.json({ success: true, status: 'active' });
        }
        catch (err) {
            logger.error(`PayPal Activate Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to resume subscription' });
        }
    });
    router.post('/paypal/cancel-subscription', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const userRes = await supabase_1.db.query('SELECT subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            const subId = userRes.rows[0]?.subscription_id;
            if (!subId || userRes.rows[0]?.subscription_provider !== 'paypal') {
                return res.status(400).json({ error: 'No active PayPal subscription found' });
            }
            const { ok, status } = await (0, paypal_1.paypalFetch)(`/v1/billing/subscriptions/${encodeURIComponent(subId)}/cancel`, 'POST', { reason: 'User requested cancellation' });
            if (!ok && status !== 204) {
                return res.status(500).json({ error: 'Failed to cancel PayPal subscription' });
            }
            // Keep subscription_id & provider intact so late webhooks match & support can trace it
            await supabase_1.db.query(`UPDATE users
         SET subscription_status = 'cancel_at_period_end', cancel_at_period_end = TRUE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2`, [session.githubId, subId]);
            return res.json({ success: true, status: 'cancel_at_period_end' });
        }
        catch (err) {
            logger.error(`PayPal Cancel Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to cancel subscription' });
        }
    });
    // ─── PAYPAL WEBHOOK ────────────────────────────────────────
    router.post('/paypal/webhook', async (req, res) => {
        try {
            const webhookId = process.env.PAYPAL_WEBHOOK_ID;
            if (!webhookId)
                return res.status(500).json({ error: 'PayPal webhook not configured' });
            const { data: verifyData } = await (0, paypal_1.paypalFetch)('/v1/notifications/verify-webhook-signature', 'POST', {
                transmission_id: req.headers['paypal-transmission-id'],
                transmission_time: req.headers['paypal-transmission-time'],
                cert_url: req.headers['paypal-cert-url'],
                auth_algo: req.headers['paypal-auth-algo'],
                transmission_sig: req.headers['paypal-transmission-sig'],
                webhook_id: webhookId,
                webhook_event: req.body
            });
            if (verifyData?.verification_status !== 'SUCCESS') {
                return res.status(401).json({ error: 'Invalid PayPal webhook signature' });
            }
            const rawId = req.body?.id;
            if (!rawId)
                return res.json({ received: true });
            const eventType = String(req.body?.event_type || '');
            const resource = req.body?.resource || {};
            const saleId = resource?.id || null;
            const subId = resource?.billing_agreement_id || resource?.id || null;
            const eventId = eventType === 'PAYMENT.SALE.COMPLETED' && saleId ? `pp_sale_${saleId}` : `pp_${rawId}`;
            const { duplicate } = await (0, ledger_1.withWebhookIdempotency)(eventId, 'paypal', async (client) => {
                const custom = parseJsonSafe(resource.custom_id || resource.custom);
                let githubId = Number(custom.userId || 0);
                // PayPal renewal sales often omit custom_id and only include billing_agreement_id
                if ((!Number.isFinite(githubId) || githubId <= 0) && subId) {
                    const lookup = await client.query('SELECT github_id FROM users WHERE subscription_id = $1', [subId]);
                    githubId = Number(lookup.rows?.[0]?.github_id || 0);
                }
                if (!Number.isFinite(githubId) || githubId <= 0)
                    return;
                if (eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' || eventType === 'BILLING.SUBSCRIPTION.RE-ACTIVATED') {
                    await client.query(`UPDATE users
             SET subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE,
                 last_payment_error = NULL, updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'PAYMENT.SALE.COMPLETED') {
                    // Only extend renewal if this sale isn't the exact same initial verify-payment already counted
                    const userRes = await client.query('SELECT plan, plan_expires_at, plan_started_at FROM users WHERE github_id = $1 FOR UPDATE', [githubId]);
                    const row = userRes.rows?.[0];
                    const rawPlan = custom.plan;
                    const fallbackPlan = (0, constants_1.isValidPaidPlan)(rawPlan) ? rawPlan : 'starter';
                    const stillPaid = row?.plan_expires_at && new Date(row.plan_expires_at).getTime() > Date.now();
                    const effectivePlan = stillPaid ? (0, constants_1.getHigherPlan)(row?.plan || 'free', fallbackPlan) : fallbackPlan;
                    const amountCents = Math.round(Number(resource?.amount?.total || resource?.amount?.value || 0) * 100);
                    const currency = String(resource?.amount?.currency || resource?.amount?.currency_code || 'USD');
                    // Avoid double-extending within 24h of initial verify-payment for the same subscription
                    const recentlyStarted = row?.plan_started_at && Date.now() - new Date(row.plan_started_at).getTime() < 24 * 60 * 60 * 1000;
                    if (!recentlyStarted) {
                        await client.query(`UPDATE users
               SET plan = $1,
                   subscription_status = 'active',
                   paused_at = NULL,
                   cancel_at_period_end = FALSE,
                   last_payment_error = NULL,
                   plan_expires_at = GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + INTERVAL '30 days',
                   usage_limit_cap = $2,
                   ai_budget_cap_usd = $3,
                   updated_at = NOW()
               WHERE github_id = $4 AND (subscription_id IS NULL OR subscription_id = $5)`, [effectivePlan, (0, constants_1.getLimitForPlan)(effectivePlan), (0, budget_1.getEffectiveBudgetCapUsd)(effectivePlan), githubId, subId]);
                        await (0, ledger_1.recordRevenueEventInTx)(client, {
                            eventType: 'subscription_renewed',
                            amount: amountCents,
                            currency,
                            githubId,
                            subscriptionTier: effectivePlan,
                            provider: 'paypal',
                            providerPaymentId: saleId,
                            subscriptionId: subId,
                            metadata: { eventId, eventType }
                        });
                    }
                }
                else if (eventType === 'BILLING.SUBSCRIPTION.SUSPENDED') {
                    await client.query(`UPDATE users
             SET subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'BILLING.SUBSCRIPTION.CANCELLED') {
                    await client.query(`UPDATE users
             SET subscription_status = 'cancelled', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'BILLING.SUBSCRIPTION.EXPIRED') {
                    await client.query(`UPDATE users
             SET subscription_status = 'expired', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $2)`, [githubId, subId]);
                }
                else if (eventType === 'BILLING.SUBSCRIPTION.PAYMENT.FAILED' ||
                    eventType === 'PAYMENT.SALE.DENIED') {
                    await client.query(`UPDATE users
             SET subscription_status = CASE WHEN subscription_status IN ('active', 'pending') THEN 'past_due' ELSE subscription_status END,
                 last_payment_error = $2,
                 updated_at = NOW()
             WHERE github_id = $1 AND (subscription_id IS NULL OR subscription_id = $3)`, [githubId, shortError(eventType), subId]);
                    await (0, ledger_1.recordRevenueEventInTx)(client, {
                        eventType: 'payment_failed',
                        amount: 0,
                        currency: String(resource?.amount?.currency || 'USD'),
                        githubId,
                        subscriptionTier: custom.plan || null,
                        provider: 'paypal',
                        providerPaymentId: saleId ? `fail_${saleId}` : null,
                        subscriptionId: subId,
                        metadata: { eventId, eventType }
                    });
                }
                else if (eventType === 'PAYMENT.SALE.REFUNDED') {
                    const amountCents = Math.round(Number(resource?.amount?.total || resource?.amount?.value || 0) * 100);
                    await (0, ledger_1.recordRevenueEventInTx)(client, {
                        eventType: 'refund_issued',
                        amount: -Math.abs(amountCents),
                        currency: String(resource?.amount?.currency || 'USD'),
                        githubId,
                        subscriptionTier: null,
                        provider: 'paypal',
                        providerPaymentId: saleId ? `refund_${saleId}` : null,
                        subscriptionId: subId,
                        metadata: { eventId, eventType }
                    });
                }
                else if (eventType === 'PAYMENT.SALE.REVERSED') {
                    const amountCents = Math.round(Number(resource?.amount?.total || resource?.amount?.value || 0) * 100);
                    await client.query(`UPDATE users SET last_payment_error = 'chargeback_received', updated_at = NOW() WHERE github_id = $1`, [githubId]);
                    await (0, ledger_1.recordRevenueEventInTx)(client, {
                        eventType: 'chargeback_received',
                        amount: -Math.abs(amountCents),
                        currency: String(resource?.amount?.currency || 'USD'),
                        githubId,
                        subscriptionTier: null,
                        provider: 'paypal',
                        providerPaymentId: saleId ? `rev_${saleId}` : null,
                        subscriptionId: subId,
                        metadata: { eventId, eventType }
                    });
                }
            });
            return res.json({ received: true, ...(duplicate ? { duplicate: true } : {}) });
        }
        catch (err) {
            logger.error(`PayPal Webhook Error: ${err.message}`);
            return res.status(500).json({ error: 'Webhook processing failed' });
        }
    });
    // ─── STARTER -> PRO UPGRADE (One-time order for both providers) ──
    router.post('/subscription/upgrade', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { region } = req.body || {};
            if (!(0, constants_1.isValidRegion)(region))
                return res.status(400).json({ error: 'Invalid region' });
            const userRes = await supabase_1.db.query('SELECT plan, subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            if (userRes.rowCount === 0)
                return res.status(404).json({ error: 'User not found' });
            const user = userRes.rows[0];
            const eligibility = (0, security_1.assertUpgradeEligible)(user.plan);
            if (!eligibility.ok)
                return res.status(403).json({ error: eligibility.reason });
            const provider = user.subscription_provider || (region === 'IN' ? 'razorpay' : 'paypal');
            if (provider === 'paypal') {
                const effectiveRegion = region === 'IN' ? 'US' : region;
                const orderAmount = (constants_1.UPGRADE_PRICE_CENTS[effectiveRegion] / 100).toFixed(2);
                const orderCurrency = constants_1.PRICING[effectiveRegion].pro.currency;
                const appUrl = getAppUrl();
                const { ok, data: orderData } = await (0, paypal_1.paypalFetch)('/v2/checkout/orders', 'POST', {
                    intent: 'CAPTURE',
                    purchase_units: [
                        {
                            custom_id: JSON.stringify({ userId: session.githubId, upgrade: 'starter_to_pro' }),
                            amount: { currency_code: orderCurrency, value: orderAmount },
                            description: 'PRIX AI one-time upgrade: Starter to Pro'
                        }
                    ],
                    application_context: {
                        return_url: `${appUrl}/checkout/success?upgrade=true`,
                        cancel_url: `${appUrl}/checkout/cancel`
                    }
                });
                const approveUrl = (orderData?.links || []).find((l) => l.rel === 'approve')?.href;
                if (!ok || !approveUrl) {
                    return res.status(500).json({ error: 'Failed to create PayPal upgrade order' });
                }
                return res.json({ success: true, provider: 'paypal', orderId: orderData.id, approvalUrl: approveUrl });
            }
            const amount = constants_1.UPGRADE_PRICE_CENTS[region];
            const currency = constants_1.PRICING[region].pro.currency;
            const order = await (0, razorpay_1.razorpayFetch)('/orders', 'POST', {
                amount,
                currency,
                notes: {
                    userId: String(session.githubId),
                    upgrade: 'starter_to_pro',
                    targetPlan: 'pro'
                }
            });
            return res.json({
                success: true,
                provider: 'razorpay',
                orderId: order.id,
                amount,
                currency,
                keyId: process.env.RAZORPAY_KEY_ID
            });
        }
        catch (err) {
            logger.error(`Subscription Upgrade Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to start upgrade' });
        }
    });
}
//# sourceMappingURL=billing.js.map