"use strict";
/**
 * PRIX Hardened Billing Routes (Razorpay + PayPal + Upgrades)
 *
 * All payment secrets live strictly here on the HF Space backend.
 * Fixes every critical billing flaw from the old frontend:
 *   - No `'use server'` exported PayPal token getters
 *   - Constant-time HMAC verification (`timingSafeEqual`)
 *   - Verifies `plan_id` + owner metadata (`userId === session.githubId`) on verify-payment
 *   - Enforces `currentPlan === 'starter'` on discounted Starter -> Pro upgrade
 *   - One-time PayPal charge order for upgrades (not recurring $2.99/mo!)
 *   - Transactional webhook idempotency (insert INSIDE transaction, rollback on error)
 *   - Validates redirect return/cancel URLs against allowlist (blocks open redirects)
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerBillingRoutes = registerBillingRoutes;
const supabase_1 = require("../supabase");
const session_1 = require("../auth/session");
const constants_1 = require("../billing/constants");
const security_1 = require("../billing/security");
function getAppUrl() {
    return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(/\/$/, '');
}
function razorpayAuthHeader() {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
        throw new Error('Razorpay credentials are not configured.');
    }
    return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
}
async function razorpayFetch(path, method, body) {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
        method,
        headers: {
            Authorization: razorpayAuthHeader(),
            'Content-Type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data?.error?.description || `Razorpay API error (${res.status})`);
    }
    return data;
}
function paypalBaseUrl() {
    return process.env.PAYPAL_SANDBOX === 'true'
        ? 'https://api-m.sandbox.paypal.com'
        : 'https://api-m.paypal.com';
}
let cachedPayPalToken = null;
async function getPayPalToken() {
    if (cachedPayPalToken && Date.now() < cachedPayPalToken.expiresAt - 60_000) {
        return cachedPayPalToken.token;
    }
    const clientId = process.env.PAYPAL_CLIENT_ID;
    const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
        throw new Error('PayPal credentials are not configured.');
    }
    const res = await fetch(`${paypalBaseUrl()}/v1/oauth2/token`, {
        method: 'POST',
        headers: {
            Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials'
    });
    const data = await res.json();
    if (!res.ok || !data?.access_token) {
        throw new Error('Failed to authenticate with PayPal');
    }
    cachedPayPalToken = {
        token: data.access_token,
        expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000
    };
    return data.access_token;
}
async function getOrCreateRazorpayPlan(plan, region) {
    const internalPlanId = `${plan}_${region}`;
    const existing = await supabase_1.db.query('SELECT razorpay_plan_id FROM razorpay_plans WHERE internal_plan_id = $1', [internalPlanId]);
    if (existing.rowCount && existing.rows[0].razorpay_plan_id) {
        return existing.rows[0].razorpay_plan_id;
    }
    const p = constants_1.PRICING[region][plan];
    const created = await razorpayFetch('/plans', 'POST', {
        period: 'monthly',
        interval: 1,
        item: {
            name: `PRIX AI ${plan.toUpperCase()} (${region})`,
            amount: p.price,
            currency: p.currency,
            description: `Monthly PRIX AI ${plan} subscription`
        }
    });
    await supabase_1.db.query(`INSERT INTO razorpay_plans (internal_plan_id, razorpay_plan_id, amount, currency)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (internal_plan_id) DO UPDATE SET razorpay_plan_id = EXCLUDED.razorpay_plan_id`, [internalPlanId, created.id, p.price, p.currency]);
    return created.id;
}
async function getOrCreatePayPalProduct() {
    const existing = await supabase_1.db.query('SELECT product_id FROM paypal_plans WHERE internal_plan_id = $1', ['product_prix_ai']);
    if (existing.rowCount && existing.rows[0].product_id) {
        return existing.rows[0].product_id;
    }
    const token = await getPayPalToken();
    const res = await fetch(`${paypalBaseUrl()}/v1/catalogs/products`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            name: 'PRIX AI Code Auditor',
            type: 'SERVICE',
            category: 'SOFTWARE'
        })
    });
    const data = await res.json();
    if (!res.ok || !data?.id)
        throw new Error('Failed to create PayPal product');
    await supabase_1.db.query(`INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, 0, 'USD')
     ON CONFLICT (internal_plan_id) DO NOTHING`, ['product_prix_ai', data.id, data.id]);
    return data.id;
}
async function getOrCreatePayPalPlan(plan, region) {
    const effectiveRegion = region === 'IN' ? 'US' : region;
    const internalPlanId = `${plan}_paypal_${effectiveRegion}`;
    const existing = await supabase_1.db.query('SELECT paypal_plan_id FROM paypal_plans WHERE internal_plan_id = $1', [internalPlanId]);
    if (existing.rowCount && existing.rows[0].paypal_plan_id) {
        return existing.rows[0].paypal_plan_id;
    }
    const productId = await getOrCreatePayPalProduct();
    const p = constants_1.PRICING[effectiveRegion][plan];
    const value = (p.price / 100).toFixed(2);
    const token = await getPayPalToken();
    const res = await fetch(`${paypalBaseUrl()}/v1/billing/plans`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            product_id: productId,
            name: `PRIX AI ${plan.toUpperCase()} (${effectiveRegion})`,
            status: 'ACTIVE',
            billing_cycles: [
                {
                    frequency: { interval_unit: 'MONTH', interval_count: 1 },
                    tenure_type: 'REGULAR',
                    sequence: 1,
                    total_cycles: 0,
                    pricing_scheme: { fixed_price: { value, currency_code: p.currency } }
                }
            ],
            payment_preferences: {
                auto_bill_outstanding: true,
                payment_failure_threshold: 2
            }
        })
    });
    const data = await res.json();
    if (!res.ok || !data?.id)
        throw new Error('Failed to create PayPal plan');
    await supabase_1.db.query(`INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (internal_plan_id) DO UPDATE SET paypal_plan_id = EXCLUDED.paypal_plan_id`, [internalPlanId, data.id, productId, p.price, p.currency]);
    return data.id;
}
async function activatePaidPlanInTx(client, githubId, plan, subscriptionId, provider, amount, currency, eventId) {
    await client.query(`INSERT INTO processed_webhooks (event_id, provider) VALUES ($1, $2)`, [eventId, provider]);
    await client.query(`UPDATE users
     SET plan = $1, subscription_id = $2, subscription_provider = $3,
         plan_started_at = NOW(), plan_expires_at = NOW() + INTERVAL '30 days',
         billing_day = EXTRACT(DAY FROM NOW()),
         usage_limit_cap = $4, queued_plan = NULL, updated_at = NOW()
     WHERE github_id = $5`, [plan, subscriptionId, provider, (0, constants_1.getLimitForPlan)(plan), githubId]);
    await client.query(`INSERT INTO revenue_events (event_type, amount, currency, github_id, subscription_tier, metadata)
     VALUES ('subscription_started', $1, $2, $3, $4, $5)`, [amount, currency, githubId, plan, JSON.stringify({ provider, subscriptionId })]);
    // Mark referral as purchased if applicable
    const refRes = await client.query(`UPDATE referrals
     SET has_purchased = TRUE, purchased_plan = $1, purchased_amount = $2
     WHERE referred_github_id = $3 AND has_purchased = FALSE
     RETURNING affiliate_id`, [plan, amount, githubId]);
    if (refRes.rowCount && refRes.rows[0]?.affiliate_id) {
        await client.query('UPDATE affiliate_users SET paid_referral_count = paid_referral_count + 1 WHERE id = $1', [refRes.rows[0].affiliate_id]);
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
            const planId = await getOrCreateRazorpayPlan(plan, region);
            const subscription = await razorpayFetch('/subscriptions', 'POST', {
                plan_id: planId,
                total_count: 120,
                quantity: 1,
                customer_notify: 1,
                notes: {
                    userId: String(session.githubId),
                    plan,
                    region
                }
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
    // ─── RAZORPAY VERIFY PAYMENT ───────────────────────────────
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
            // Fetch authoritative subscription from Razorpay — NEVER trust client plan/userId
            const sub = await razorpayFetch(`/subscriptions/${encodeURIComponent(razorpay_subscription_id)}`, 'GET');
            const ownerCheck = (0, security_1.assertSubscriptionOwnership)(sub?.notes?.userId, session.githubId);
            if (!ownerCheck.ok) {
                return res.status(403).json({ error: ownerCheck.reason });
            }
            const planRow = await supabase_1.db.query('SELECT razorpay_plan_id, amount, currency FROM razorpay_plans WHERE internal_plan_id = $1', [`${plan}_${region}`]);
            const planCheck = (0, security_1.assertPlanMatches)(planRow.rows[0]?.razorpay_plan_id, sub?.plan_id);
            if (!planCheck.ok) {
                return res.status(400).json({ error: planCheck.reason });
            }
            const eventId = `rzp_verify_${razorpay_payment_id}`;
            const client = await supabase_1.db.getPool().connect();
            try {
                await client.query('BEGIN');
                const dup = await client.query('SELECT 1 FROM processed_webhooks WHERE event_id = $1', [eventId]);
                if (dup.rowCount === 0) {
                    await activatePaidPlanInTx(client, session.githubId, plan, razorpay_subscription_id, 'razorpay', Number(planRow.rows[0].amount || 0), String(planRow.rows[0].currency || 'INR'), eventId);
                }
                await client.query('COMMIT');
            }
            catch (txErr) {
                await client.query('ROLLBACK');
                throw txErr;
            }
            finally {
                client.release();
            }
            return res.json({ success: true, plan });
        }
        catch (err) {
            logger.error(`Razorpay Verify Error: ${err.message}`);
            return res.status(500).json({ error: 'Payment verification failed' });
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
            const provider = userRes.rows[0]?.subscription_provider;
            if (!subId || provider !== 'razorpay') {
                return res.status(400).json({ error: 'No active Razorpay subscription found' });
            }
            await razorpayFetch(`/subscriptions/${encodeURIComponent(subId)}/cancel`, 'POST', {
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
    // ─── RAZORPAY WEBHOOK (HMAC + Transactional Idempotency) ──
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
        const eventId = `rzp_${event?.payload?.payment?.entity?.id || subEntity?.id || ''}_${eventType}`;
        if (!eventId || eventType === 'subscription.authenticated') {
            return res.json({ received: true });
        }
        const client = await supabase_1.db.getPool().connect();
        try {
            await client.query('BEGIN');
            const dup = await client.query('SELECT 1 FROM processed_webhooks WHERE event_id = $1', [eventId]);
            if (dup.rowCount && dup.rowCount > 0) {
                await client.query('COMMIT');
                return res.json({ received: true, duplicate: true });
            }
            await client.query('INSERT INTO processed_webhooks (event_id, provider) VALUES ($1, $2)', [
                eventId,
                'razorpay'
            ]);
            const githubId = Number(subEntity?.notes?.userId);
            if (eventType === 'subscription.charged' && Number.isFinite(githubId) && githubId > 0) {
                const plan = subEntity?.notes?.plan === 'pro' ? 'pro' : 'starter';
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
            else if (['subscription.cancelled', 'subscription.halted'].includes(eventType) &&
                Number.isFinite(githubId) &&
                githubId > 0) {
                await client.query(`UPDATE users SET subscription_id = NULL, subscription_provider = NULL, updated_at = NOW() WHERE github_id = $1`, [githubId]);
            }
            await client.query('COMMIT');
            return res.json({ received: true });
        }
        catch (err) {
            await client.query('ROLLBACK');
            logger.error(`Razorpay Webhook Error: ${err.message}`);
            return res.status(500).json({ error: 'Webhook processing failed' });
        }
        finally {
            client.release();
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
            const planId = await getOrCreatePayPalPlan(plan, region);
            const token = await getPayPalToken();
            const subRes = await fetch(`${paypalBaseUrl()}/v1/billing/subscriptions`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    plan_id: planId,
                    custom_id: JSON.stringify({ userId: session.githubId, plan, region }),
                    application_context: {
                        brand_name: 'PRIX AI',
                        user_action: 'SUBSCRIBE_NOW',
                        return_url: safeReturn,
                        cancel_url: safeCancel
                    }
                })
            });
            const subData = await subRes.json();
            const approvalLink = (subData?.links || []).find((l) => l.rel === 'approve')?.href;
            if (!subRes.ok || !subData?.id || !approvalLink) {
                return res.status(500).json({ error: 'Failed to create PayPal subscription' });
            }
            return res.json({ success: true, subscriptionId: subData.id, approvalUrl: approvalLink });
        }
        catch (err) {
            logger.error(`PayPal Checkout Error: ${err.message}`);
            return res.status(500).json({ error: 'Failed to initialize PayPal checkout' });
        }
    });
    // ─── PAYPAL VERIFY PAYMENT ─────────────────────────────────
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
            const token = await getPayPalToken();
            const subRes = await fetch(`${paypalBaseUrl()}/v1/billing/subscriptions/${encodeURIComponent(subscription_id)}`, { headers: { Authorization: `Bearer ${token}` } });
            if (!subRes.ok) {
                return res.status(400).json({ error: 'Failed to fetch PayPal subscription' });
            }
            const sub = await subRes.json();
            if (sub.status !== 'ACTIVE' && sub.status !== 'APPROVED') {
                return res.status(400).json({ error: `Subscription is not active (${sub.status})` });
            }
            let customMeta = {};
            try {
                customMeta = JSON.parse(sub.custom_id || '{}');
            }
            catch {
                customMeta = {};
            }
            const ownerCheck = (0, security_1.assertSubscriptionOwnership)(customMeta.userId, session.githubId);
            if (!ownerCheck.ok) {
                return res.status(403).json({ error: ownerCheck.reason });
            }
            const effectiveRegion = region === 'IN' ? 'US' : region;
            const planRow = await supabase_1.db.query('SELECT paypal_plan_id, amount, currency FROM paypal_plans WHERE internal_plan_id = $1', [`${plan}_paypal_${effectiveRegion}`]);
            const planCheck = (0, security_1.assertPlanMatches)(planRow.rows[0]?.paypal_plan_id, sub.plan_id);
            if (!planCheck.ok) {
                return res.status(400).json({ error: planCheck.reason });
            }
            const eventId = `pp_verify_${subscription_id}`;
            const client = await supabase_1.db.getPool().connect();
            try {
                await client.query('BEGIN');
                const dup = await client.query('SELECT 1 FROM processed_webhooks WHERE event_id = $1', [eventId]);
                if (dup.rowCount === 0) {
                    await activatePaidPlanInTx(client, session.githubId, plan, subscription_id, 'paypal', Number(planRow.rows[0].amount || 0), String(planRow.rows[0].currency || 'USD'), eventId);
                }
                await client.query('COMMIT');
            }
            catch (txErr) {
                await client.query('ROLLBACK');
                throw txErr;
            }
            finally {
                client.release();
            }
            return res.json({ success: true, plan });
        }
        catch (err) {
            logger.error(`PayPal Verify Error: ${err.message}`);
            return res.status(500).json({ error: 'PayPal verification failed' });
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
            const provider = userRes.rows[0]?.subscription_provider;
            if (!subId || provider !== 'paypal') {
                return res.status(400).json({ error: 'No active PayPal subscription found' });
            }
            const token = await getPayPalToken();
            const cancelRes = await fetch(`${paypalBaseUrl()}/v1/billing/subscriptions/${encodeURIComponent(subId)}/cancel`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ reason: 'User requested cancellation' })
            });
            if (!cancelRes.ok && cancelRes.status !== 204) {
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
            if (!webhookId) {
                return res.status(500).json({ error: 'PayPal webhook not configured' });
            }
            const token = await getPayPalToken();
            const verifyRes = await fetch(`${paypalBaseUrl()}/v1/notifications/verify-webhook-signature`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    transmission_id: req.headers['paypal-transmission-id'],
                    transmission_time: req.headers['paypal-transmission-time'],
                    cert_url: req.headers['paypal-cert-url'],
                    auth_algo: req.headers['paypal-auth-algo'],
                    transmission_sig: req.headers['paypal-transmission-sig'],
                    webhook_id: webhookId,
                    webhook_event: req.body
                })
            });
            const verifyData = await verifyRes.json();
            if (verifyData?.verification_status !== 'SUCCESS') {
                return res.status(401).json({ error: 'Invalid PayPal webhook signature' });
            }
            const eventId = `pp_${req.body?.id || ''}`;
            const eventType = String(req.body?.event_type || '');
            const resource = req.body?.resource || {};
            const client = await supabase_1.db.getPool().connect();
            try {
                await client.query('BEGIN');
                const dup = await client.query('SELECT 1 FROM processed_webhooks WHERE event_id = $1', [eventId]);
                if (dup.rowCount && dup.rowCount > 0) {
                    await client.query('COMMIT');
                    return res.json({ received: true, duplicate: true });
                }
                await client.query('INSERT INTO processed_webhooks (event_id, provider) VALUES ($1, $2)', [
                    eventId,
                    'paypal'
                ]);
                if (['BILLING.SUBSCRIPTION.CANCELLED', 'BILLING.SUBSCRIPTION.SUSPENDED', 'BILLING.SUBSCRIPTION.EXPIRED'].includes(eventType)) {
                    let custom = {};
                    try {
                        custom = JSON.parse(resource.custom_id || '{}');
                    }
                    catch {
                        custom = {};
                    }
                    if (Number(custom.userId) > 0) {
                        await client.query('UPDATE users SET subscription_id = NULL, subscription_provider = NULL, updated_at = NOW() WHERE github_id = $1', [Number(custom.userId)]);
                    }
                }
                await client.query('COMMIT');
                return res.json({ received: true });
            }
            catch (txErr) {
                await client.query('ROLLBACK');
                throw txErr;
            }
            finally {
                client.release();
            }
        }
        catch (err) {
            logger.error(`PayPal Webhook Error: ${err.message}`);
            return res.status(500).json({ error: 'Webhook processing failed' });
        }
    });
    // ─── STARTER -> PRO UPGRADE (Fixed: checks Starter + one-time PayPal order) ──
    router.post('/subscription/upgrade', async (req, res) => {
        const session = (0, session_1.getSessionFromRequest)(req);
        if (!session)
            return res.status(401).json({ error: 'Unauthorized' });
        try {
            const { region } = req.body || {};
            if (!(0, constants_1.isValidRegion)(region)) {
                return res.status(400).json({ error: 'Invalid region' });
            }
            const userRes = await supabase_1.db.query('SELECT plan, subscription_id, subscription_provider FROM users WHERE github_id = $1', [session.githubId]);
            if (userRes.rowCount === 0)
                return res.status(404).json({ error: 'User not found' });
            const user = userRes.rows[0];
            const eligibility = (0, security_1.assertUpgradeEligible)(user.plan);
            if (!eligibility.ok) {
                return res.status(403).json({ error: eligibility.reason });
            }
            const provider = user.subscription_provider || (region === 'IN' ? 'razorpay' : 'paypal');
            const amount = constants_1.UPGRADE_PRICE_CENTS[region];
            const currency = constants_1.PRICING[region].pro.currency;
            if (provider === 'paypal') {
                const effectiveRegion = region === 'IN' ? 'US' : region;
                const orderAmount = (constants_1.UPGRADE_PRICE_CENTS[effectiveRegion] / 100).toFixed(2);
                const orderCurrency = constants_1.PRICING[effectiveRegion].pro.currency;
                const appUrl = getAppUrl();
                const token = await getPayPalToken();
                const orderRes = await fetch(`${paypalBaseUrl()}/v2/checkout/orders`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${token}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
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
                    })
                });
                const orderData = await orderRes.json();
                const approveUrl = (orderData?.links || []).find((l) => l.rel === 'approve')?.href;
                if (!orderRes.ok || !approveUrl) {
                    return res.status(500).json({ error: 'Failed to create PayPal upgrade order' });
                }
                return res.json({ success: true, provider: 'paypal', orderId: orderData.id, approvalUrl: approveUrl });
            }
            // Razorpay one-time upgrade order (never silently creates a cheap recurring sub)
            const order = await razorpayFetch('/orders', 'POST', {
                amount,
                currency,
                notes: {
                    userId: String(session.githubId),
                    upgrade: 'starter_to_pro',
                    targetPlan: 'pro'
                }
            });
            void constants_1.PLAN_LIMITS;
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