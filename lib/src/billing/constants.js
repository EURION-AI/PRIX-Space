"use strict";
/**
 * Single Source of Truth for PRIX Billing Plans, 30% AI Budget Caps & Redirect Allowlists
 *
 * Plan tiers (aligned with src/budget.ts):
 *   - free:     $0.00/mo  | $0.00 cap (:free models only) | 15–30 PRs/mo
 *   - starter:  $2.99/mo  | $0.90 cap (30%) | ~117–409 PRs/mo
 *   - pro:      $5.99/mo  | $1.80 cap (30%) | ~234–818 PRs/mo
 *   - pro_plus: $8.99/mo  | $2.70 cap (30%) | ~351–1,227 PRs/mo
 *   - team:     $19.00/mo | $5.70 cap (30%) | ~740–2,591 PRs/mo
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_ALLOWED_ORIGINS = exports.AFFILIATE_TIERS = exports.UPGRADE_PRICE_CENTS = exports.PRICING = exports.FREE_MAX_REPOS = exports.PLAN_BUDGET_CAPS_USD = exports.PLAN_LIMITS = exports.PLAN_RANK = void 0;
exports.getHigherPlan = getHigherPlan;
exports.isBlockingActiveSubscription = isBlockingActiveSubscription;
exports.getAllowedOrigins = getAllowedOrigins;
exports.getLimitForPlan = getLimitForPlan;
exports.getBudgetCapForPlan = getBudgetCapForPlan;
exports.isValidRegion = isValidRegion;
exports.isValidPaidPlan = isValidPaidPlan;
exports.validateRedirectUrl = validateRedirectUrl;
const budget_1 = require("../budget");
exports.PLAN_RANK = {
    free: 0,
    starter: 1,
    pro: 2,
    pro_plus: 3,
    team: 4
};
/**
 * Returns whichever plan tier is higher (`free < starter < pro < pro_plus < team`).
 * Protects one-time upgraded users (e.g. Starter -> Pro) from being downgraded
 * when their original lower-tier recurring subscription renews.
 */
function getHigherPlan(a, b) {
    const normA = (a || 'free').trim().toLowerCase();
    const normB = (b || 'free').trim().toLowerCase();
    const rankA = exports.PLAN_RANK[normA] ?? 0;
    const rankB = exports.PLAN_RANK[normB] ?? 0;
    return rankA >= rankB ? (exports.PLAN_RANK[normA] !== undefined ? normA : 'free') : (exports.PLAN_RANK[normB] !== undefined ? normB : 'free');
}
/**
 * Returns true if the user already has a live subscription that blocks starting
 * a duplicate checkout (prevents double-billing).
 */
function isBlockingActiveSubscription(user) {
    if (!user.subscription_id)
        return false;
    const status = String(user.subscription_status || 'none').toLowerCase();
    if (status !== 'active' && status !== 'paused' && status !== 'past_due') {
        return false;
    }
    if (!user.plan_expires_at)
        return true;
    return new Date(user.plan_expires_at).getTime() > Date.now();
}
exports.PLAN_LIMITS = {
    free: 30,
    starter: 450,
    pro: 1000,
    pro_plus: 1500,
    team: 3000
};
exports.PLAN_BUDGET_CAPS_USD = {
    free: 0,
    starter: Math.round(budget_1.PLAN_PRICES_USD.starter * budget_1.DEFAULT_BUDGET_CAP_RATIO * 100) / 100, // 0.90
    pro: Math.round(budget_1.PLAN_PRICES_USD.pro * budget_1.DEFAULT_BUDGET_CAP_RATIO * 100) / 100, // 1.80
    pro_plus: Math.round(budget_1.PLAN_PRICES_USD.pro_plus * budget_1.DEFAULT_BUDGET_CAP_RATIO * 100) / 100, // 2.70
    team: Math.round(budget_1.PLAN_PRICES_USD.team * budget_1.DEFAULT_BUDGET_CAP_RATIO * 100) / 100 // 5.70
};
exports.FREE_MAX_REPOS = 5;
exports.PRICING = {
    IN: {
        starter: { price: 24900, currency: 'INR', symbol: '₹', display: '₹249' },
        pro: { price: 49900, currency: 'INR', symbol: '₹', display: '₹499' },
        pro_plus: { price: 74900, currency: 'INR', symbol: '₹', display: '₹749' },
        team: { price: 159900, currency: 'INR', symbol: '₹', display: '₹1,599' }
    },
    GB: {
        starter: { price: 249, currency: 'GBP', symbol: '£', display: '£2.49' },
        pro: { price: 499, currency: 'GBP', symbol: '£', display: '£4.99' },
        pro_plus: { price: 699, currency: 'GBP', symbol: '£', display: '£6.99' },
        team: { price: 1499, currency: 'GBP', symbol: '£', display: '£14.99' }
    },
    EU: {
        starter: { price: 279, currency: 'EUR', symbol: '€', display: '€2.79' },
        pro: { price: 549, currency: 'EUR', symbol: '€', display: '€5.49' },
        pro_plus: { price: 829, currency: 'EUR', symbol: '€', display: '€8.29' },
        team: { price: 1749, currency: 'EUR', symbol: '€', display: '€17.49' }
    },
    US: {
        starter: { price: 299, currency: 'USD', symbol: '$', display: '$2.99' },
        pro: { price: 599, currency: 'USD', symbol: '$', display: '$5.99' },
        pro_plus: { price: 899, currency: 'USD', symbol: '$', display: '$8.99' },
        team: { price: 1900, currency: 'USD', symbol: '$', display: '$19.00' }
    }
};
/** Difference between Starter ($2.99) and Pro ($5.99) for discounted one-time upgrade */
exports.UPGRADE_PRICE_CENTS = {
    IN: 25000,
    US: 300,
    GB: 250,
    EU: 270
};
exports.AFFILIATE_TIERS = {
    free: { requiredReferrals: 0 },
    starter: { requiredReferrals: 2 },
    pro: { requiredReferrals: 3 }
};
exports.DEFAULT_ALLOWED_ORIGINS = [
    'https://www.prixai.xyz',
    'https://prixai.xyz',
    'http://localhost:3000'
];
function getAllowedOrigins() {
    const extra = (process.env.PRIX_ALLOWED_ORIGINS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    const appUrl = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').trim();
    const origins = new Set([...exports.DEFAULT_ALLOWED_ORIGINS, ...extra]);
    if (appUrl) {
        try {
            origins.add(new URL(appUrl).origin);
        }
        catch {
            // ignore malformed APP_URL
        }
    }
    return Array.from(origins);
}
function getLimitForPlan(plan) {
    const key = (plan || 'free').trim().toLowerCase();
    return exports.PLAN_LIMITS[key] ?? exports.PLAN_LIMITS.free;
}
function getBudgetCapForPlan(plan) {
    const key = (plan || 'free').trim().toLowerCase();
    return exports.PLAN_BUDGET_CAPS_USD[key] ?? 0;
}
function isValidRegion(region) {
    return typeof region === 'string' && Object.prototype.hasOwnProperty.call(exports.PRICING, region);
}
function isValidPaidPlan(plan) {
    return plan === 'starter' || plan === 'pro' || plan === 'pro_plus' || plan === 'team';
}
/**
 * Validates that a redirect/return/cancel URL belongs to an allowlisted origin.
 * Prevents open-redirect attacks in PayPal/OAuth flows.
 */
function validateRedirectUrl(candidate, fallbackUrl, allowedOrigins = getAllowedOrigins()) {
    if (typeof candidate !== 'string' || !candidate.trim()) {
        return fallbackUrl;
    }
    try {
        const parsed = new URL(candidate);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return fallbackUrl;
        }
        if (allowedOrigins.includes(parsed.origin)) {
            return parsed.toString();
        }
        return fallbackUrl;
    }
    catch {
        return fallbackUrl;
    }
}
//# sourceMappingURL=constants.js.map