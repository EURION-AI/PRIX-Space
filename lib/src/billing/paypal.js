"use strict";
/**
 * PayPal REST API Client + Single-Flight Token Cache + In-Memory Plan Cache
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.paypalBaseUrl = paypalBaseUrl;
exports.getPayPalToken = getPayPalToken;
exports.paypalFetch = paypalFetch;
exports.getOrCreatePayPalProduct = getOrCreatePayPalProduct;
exports.getOrCreatePayPalPlan = getOrCreatePayPalPlan;
const supabase_1 = require("../supabase");
const constants_1 = require("./constants");
const PAYPAL_TIMEOUT_MS = 10_000;
let cachedPayPalToken = null;
let inflightTokenPromise = null;
let cachedProductId = null;
const planIdCache = new Map();
function paypalBaseUrl() {
    return process.env.PAYPAL_SANDBOX === 'true'
        ? 'https://api-m.sandbox.paypal.com'
        : 'https://api-m.paypal.com';
}
/**
 * Single-flight OAuth token getter — prevents thundering herd when
 * multiple concurrent checkouts hit an expired token simultaneously.
 */
async function getPayPalToken() {
    if (cachedPayPalToken && Date.now() < cachedPayPalToken.expiresAt - 60_000) {
        return cachedPayPalToken.token;
    }
    if (inflightTokenPromise) {
        return inflightTokenPromise;
    }
    inflightTokenPromise = (async () => {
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
            body: 'grant_type=client_credentials',
            signal: AbortSignal.timeout(PAYPAL_TIMEOUT_MS)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.access_token) {
            throw new Error('Failed to authenticate with PayPal');
        }
        cachedPayPalToken = {
            token: data.access_token,
            expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000
        };
        return data.access_token;
    })().finally(() => {
        inflightTokenPromise = null;
    });
    return inflightTokenPromise;
}
async function paypalFetch(path, method, body) {
    const token = await getPayPalToken();
    const res = await fetch(`${paypalBaseUrl()}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(PAYPAL_TIMEOUT_MS)
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
}
async function getOrCreatePayPalProduct() {
    if (cachedProductId)
        return cachedProductId;
    const existing = await supabase_1.db.query('SELECT product_id FROM paypal_plans WHERE internal_plan_id = $1', ['product_prix_ai']);
    if (existing.rowCount && existing.rows[0].product_id) {
        cachedProductId = existing.rows[0].product_id;
        return cachedProductId;
    }
    const { ok, data } = await paypalFetch('/v1/catalogs/products', 'POST', {
        name: 'PRIX AI Code Auditor',
        type: 'SERVICE',
        category: 'SOFTWARE'
    });
    if (!ok || !data?.id)
        throw new Error('Failed to create PayPal product');
    await supabase_1.db.query(`INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, 0, 'USD')
     ON CONFLICT (internal_plan_id) DO NOTHING`, ['product_prix_ai', data.id, data.id]);
    cachedProductId = data.id;
    return cachedProductId;
}
async function getOrCreatePayPalPlan(plan, region) {
    const effectiveRegion = region === 'IN' ? 'US' : region;
    const internalPlanId = `${plan}_paypal_${effectiveRegion}`;
    const cached = planIdCache.get(internalPlanId);
    if (cached)
        return cached;
    const existing = await supabase_1.db.query('SELECT paypal_plan_id FROM paypal_plans WHERE internal_plan_id = $1', [internalPlanId]);
    if (existing.rowCount && existing.rows[0].paypal_plan_id) {
        const id = existing.rows[0].paypal_plan_id;
        planIdCache.set(internalPlanId, id);
        return id;
    }
    const productId = await getOrCreatePayPalProduct();
    const p = constants_1.PRICING[effectiveRegion][plan];
    const value = (p.price / 100).toFixed(2);
    const { ok, data } = await paypalFetch('/v1/billing/plans', 'POST', {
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
    });
    if (!ok || !data?.id)
        throw new Error('Failed to create PayPal plan');
    await supabase_1.db.query(`INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (internal_plan_id) DO UPDATE SET paypal_plan_id = EXCLUDED.paypal_plan_id`, [internalPlanId, data.id, productId, p.price, p.currency]);
    planIdCache.set(internalPlanId, data.id);
    return data.id;
}
//# sourceMappingURL=paypal.js.map