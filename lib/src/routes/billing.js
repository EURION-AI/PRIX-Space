"use strict";
/**
 * PRIX Hardened Billing Routes (Razorpay + PayPal + One-Time Upgrades)
 *
 * Modularized across:
 *   - `src/billing/razorpay.ts`  (REST client + plan cache + timeout)
 *   - `src/billing/paypal.ts`    (REST client + single-flight token cache + plan cache)
 *   - `src/billing/ledger.ts`    (transactions + atomic webhook idempotency + plan activation)
 *   - `src/billing/security.ts`  (constant-time HMAC + ownership/plan/upgrade guards)
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerBillingRoutes = registerBillingRoutes;
const supabase_1 = require("../supabase");
const session_1 = require("../auth/session");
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
            const eventId = `rzp_verify_${razorpay_payment_id}`;
            await (0, ledger_1.withTransaction)(client => (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, plan, razorpay_subscription_id, 'razorpay', Number(planRow.rows[0].amount || 0), String(planRow.rows[0].currency || 'INR'), eventId));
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
                await (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, 'pro', existingSubId, 'razorpay', Number(order.amount || 0), String(order.currency || 'INR'), eventId, 'subscription_upgraded');
            });
            return res.json({ success: true, plan: 'pro' });
        }
        catch (err) {
            logger.error(`Razorpay Verify Upgrade Error: ${err.message}`);
            return res.status(500).json({ error: 'Upgrade verification failed' });
        }
    });
    // ─── RAZORPAY CANCEL ───────────────────────────────────────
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
            await supabase_1.db.query('UPDATE users SET subscription_id = NULL, subscription_provider = NULL, updated_at = NOW() WHERE github_id = $1', [session.githubId]);
            return res.json({ success: true });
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
        const entityId = event?.payload?.payment?.entity?.id || subEntity?.id || '';
        if (!entityId || eventType === 'subscription.authenticated') {
            return res.json({ received: true });
        }
        try {
            const eventId = `rzp_${entityId}_${eventType}`;
            const { duplicate } = await (0, ledger_1.withWebhookIdempotency)(eventId, 'razorpay', async (client) => {
                const githubId = Number(subEntity?.notes?.userId);
                if (!Number.isFinite(githubId) || githubId <= 0)
                    return;
                if (eventType === 'subscription.charged') {
                    // Support ALL paid tiers (`starter`, `pro`, `pro_plus`, `team`) — fixes old downgrade bug!
                    const rawPlan = subEntity?.notes?.plan;
                    const plan = (0, constants_1.isValidPaidPlan)(rawPlan) ? rawPlan : 'starter';
                    await client.query(`UPDATE users
             SET plan = $1, plan_expires_at = GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + INTERVAL '30 days',
                 usage_limit_cap = $2, updated_at = NOW()
             WHERE github_id = $3`, [plan, (0, constants_1.getLimitForPlan)(plan), githubId]);
                    await client.query(`INSERT INTO revenue_events (event_type, amount, currency, github_id, subscription_tier, metadata)
             VALUES ('subscription_renewed', $1, $2, $3, $4, $5)`, [
                        Number(event?.payload?.payment?.entity?.amount || 0),
                        String(event?.payload?.payment?.entity?.currency || 'INR'),
                        githubId,
                        plan,
                        JSON.stringify({ eventId })
                    ]);
                }
                else if (['subscription.cancelled', 'subscription.halted'].includes(eventType)) {
                    await client.query('UPDATE users SET subscription_id = NULL, subscription_provider = NULL, updated_at = NOW() WHERE github_id = $1', [githubId]);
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
            await (0, ledger_1.withTransaction)(client => (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, plan, subscription_id, 'paypal', Number(planRow.rows[0].amount || 0), String(planRow.rows[0].currency || 'USD'), eventId));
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
                await (0, ledger_1.activatePaidPlanInTx)(client, session.githubId, 'pro', existingSubId, 'paypal', amountCents, currency, eventId, 'subscription_upgraded');
            });
            return res.json({ success: true, plan: 'pro' });
        }
        catch (err) {
            logger.error(`PayPal Capture Upgrade Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to complete PayPal upgrade' });
        }
    });
    // ─── PAYPAL CANCEL ─────────────────────────────────────────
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
            await supabase_1.db.query('UPDATE users SET subscription_id = NULL, subscription_provider = NULL, updated_at = NOW() WHERE github_id = $1', [session.githubId]);
            return res.json({ success: true });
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
            const eventId = `pp_${rawId}`;
            const eventType = String(req.body?.event_type || '');
            const resource = req.body?.resource || {};
            const { duplicate } = await (0, ledger_1.withWebhookIdempotency)(eventId, 'paypal', async (client) => {
                if (['BILLING.SUBSCRIPTION.CANCELLED', 'BILLING.SUBSCRIPTION.SUSPENDED', 'BILLING.SUBSCRIPTION.EXPIRED'].includes(eventType)) {
                    const custom = parseJsonSafe(resource.custom_id);
                    if (Number(custom.userId) > 0) {
                        await client.query('UPDATE users SET subscription_id = NULL, subscription_provider = NULL, updated_at = NOW() WHERE github_id = $1', [Number(custom.userId)]);
                    }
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