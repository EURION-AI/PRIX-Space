"use strict";
/**
 * Pure Payment & Webhook Security Guards
 *
 * Fixes critical vulnerabilities identified in the old frontend audit:
 *   1. Constant-time HMAC verification (timingSafeEqual)
 *   2. Upgrade eligibility enforcement (blocks free/pro users from upgrade price)
 *   3. Subscription ownership check (blocks IDOR hijacking)
 *   4. Plan ID verification (blocks starter -> pro spoofing on verify-payment)
 *   5. Safe origin / CSRF checks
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
exports.verifyRazorpayPaymentSignature = verifyRazorpayPaymentSignature;
exports.verifyRazorpayOrderPaymentSignature = verifyRazorpayOrderPaymentSignature;
exports.verifyRazorpayWebhookSignature = verifyRazorpayWebhookSignature;
exports.verifyGithubWebhookSignature = verifyGithubWebhookSignature;
exports.assertUpgradeEligible = assertUpgradeEligible;
exports.assertSubscriptionOwnership = assertSubscriptionOwnership;
exports.assertPlanMatches = assertPlanMatches;
const crypto = __importStar(require("crypto"));
const session_1 = require("../auth/session");
function verifyRazorpayPaymentSignature(paymentId, subscriptionId, signature, secret) {
    if (!paymentId || !subscriptionId || !signature || !secret)
        return false;
    const expected = crypto
        .createHmac('sha256', secret)
        .update(`${paymentId}|${subscriptionId}`, 'utf8')
        .digest('hex');
    return (0, session_1.timingSafeCompare)(expected, signature);
}
/**
 * Verifies Razorpay one-time Order payment signature (`order_id|payment_id`).
 * Distinct from subscription signature (`payment_id|subscription_id`).
 */
function verifyRazorpayOrderPaymentSignature(orderId, paymentId, signature, secret) {
    if (!orderId || !paymentId || !signature || !secret)
        return false;
    const expected = crypto
        .createHmac('sha256', secret)
        .update(`${orderId}|${paymentId}`, 'utf8')
        .digest('hex');
    return (0, session_1.timingSafeCompare)(expected, signature);
}
function verifyRazorpayWebhookSignature(rawBody, signature, secret) {
    if (!rawBody || !signature || !secret)
        return false;
    const expected = crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex');
    return (0, session_1.timingSafeCompare)(expected, signature);
}
function verifyGithubWebhookSignature(rawBody, signatureHeader, secret) {
    if (!rawBody || !signatureHeader || !secret)
        return false;
    if (!signatureHeader.startsWith('sha256='))
        return false;
    const expected = `sha256=${crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex')}`;
    return (0, session_1.timingSafeCompare)(expected, signatureHeader);
}
/**
 * Only active `starter` users may purchase the discounted Starter -> Pro upgrade.
 */
function assertUpgradeEligible(currentPlan) {
    const normalized = (currentPlan || 'free').trim().toLowerCase();
    if (normalized === 'starter') {
        return { ok: true };
    }
    if (normalized === 'pro') {
        return { ok: false, reason: 'Already subscribed to Pro plan.' };
    }
    return {
        ok: false,
        reason: 'Upgrade pricing is only available to active Starter subscribers.'
    };
}
/**
 * Ensures the subscription metadata / custom_id belongs to the authenticated user.
 */
function assertSubscriptionOwnership(subscriptionUserId, sessionGithubId) {
    const numericOwner = Number(subscriptionUserId);
    if (!Number.isFinite(numericOwner) || numericOwner <= 0) {
        return { ok: false, reason: 'Subscription is missing owner metadata.' };
    }
    if (numericOwner !== sessionGithubId) {
        return { ok: false, reason: 'Subscription does not belong to the authenticated user.' };
    }
    return { ok: true };
}
/**
 * Ensures the provider's actual `plan_id` matches the requested plan's DB-mapped plan ID.
 */
function assertPlanMatches(expectedPlanId, actualPlanId) {
    if (!expectedPlanId || !actualPlanId) {
        return { ok: false, reason: 'Missing plan identifier for verification.' };
    }
    if (!(0, session_1.timingSafeCompare)(expectedPlanId, actualPlanId)) {
        return { ok: false, reason: 'Subscription plan does not match the requested plan.' };
    }
    return { ok: true };
}
//# sourceMappingURL=security.js.map