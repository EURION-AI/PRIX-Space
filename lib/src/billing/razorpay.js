"use strict";
/**
 * Razorpay REST API Client + In-Memory Plan Cache
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.razorpayFetch = razorpayFetch;
exports.getOrCreateRazorpayPlan = getOrCreateRazorpayPlan;
const supabase_1 = require("../supabase");
const constants_1 = require("./constants");
const RAZORPAY_TIMEOUT_MS = 10_000;
const planIdCache = new Map();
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
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data?.error?.description || `Razorpay API error (${res.status})`);
    }
    return data;
}
async function getOrCreateRazorpayPlan(plan, region) {
    const internalPlanId = `${plan}_${region}`;
    const cached = planIdCache.get(internalPlanId);
    if (cached)
        return cached;
    const existing = await supabase_1.db.query('SELECT razorpay_plan_id FROM razorpay_plans WHERE internal_plan_id = $1', [internalPlanId]);
    if (existing.rowCount && existing.rows[0].razorpay_plan_id) {
        const id = existing.rows[0].razorpay_plan_id;
        planIdCache.set(internalPlanId, id);
        return id;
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
    planIdCache.set(internalPlanId, created.id);
    return created.id;
}
//# sourceMappingURL=razorpay.js.map