"use strict";
/**
 * PRIX Per-User Monthly USD Budget Caps (30% of plan price default)
 *
 * Implements graceful 3-stage degradation so no user can ever burn past
 * their cap or cause negative margin on OpenRouter:
 *   - 0–75% of cap  -> `full`      (Tier 1 specialists + Tier 2 agent tools + Global Judge)
 *   - 75–100%       -> `lite`      (Tier 1 + Judge; skips Tier 2 tool loops to cut ~50% spend)
 *   - >= 100% / free -> `free_only` (routes strictly to `:free` OpenRouter models; $0 cost)
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PLAN_PRICES_USD = exports.DEFAULT_BUDGET_CAP_RATIO = void 0;
exports.getBudgetCapRatio = getBudgetCapRatio;
exports.getEffectiveBudgetCapUsd = getEffectiveBudgetCapUsd;
exports.evaluateBudgetMode = evaluateBudgetMode;
exports.getUserSpentUsd = getUserSpentUsd;
exports.recordUserSpend = recordUserSpend;
exports.resetUserSpend = resetUserSpend;
exports.clearAllSpendLedger = clearAllSpendLedger;
exports.DEFAULT_BUDGET_CAP_RATIO = 0.3;
/** Base monthly plan prices in USD (override caps via users.usage_limit_cap). */
exports.PLAN_PRICES_USD = {
    free: 0,
    starter: 2.99,
    base: 2.99,
    pro: 5.99,
    pro_plus: 8.99,
    team: 19.0
};
function roundUsd(value) {
    return Math.round(value * 100) / 100;
}
function getBudgetCapRatio() {
    const raw = parseFloat(process.env.PRIX_BUDGET_CAP_RATIO || '');
    if (Number.isFinite(raw) && raw > 0 && raw <= 1) {
        return raw;
    }
    return exports.DEFAULT_BUDGET_CAP_RATIO;
}
/**
 * Compute effective monthly USD budget cap for a user.
 * Honors explicit positive `customCapUsd` (from users.usage_limit_cap),
 * otherwise defaults to 30% of the plan's base USD price.
 */
function getEffectiveBudgetCapUsd(plan, customCapUsd, ratio = getBudgetCapRatio()) {
    const normalizedPlan = (plan || 'free').trim().toLowerCase();
    if (normalizedPlan === 'free') {
        return 0;
    }
    if (typeof customCapUsd === 'number' && Number.isFinite(customCapUsd) && customCapUsd > 0) {
        return roundUsd(customCapUsd);
    }
    const price = exports.PLAN_PRICES_USD[normalizedPlan] ?? exports.PLAN_PRICES_USD.starter;
    return roundUsd(price * ratio);
}
/**
 * Evaluate current review execution mode based on plan, spent USD, and cap.
 */
function evaluateBudgetMode(plan, spentUsd, customCapUsd) {
    const normalizedPlan = (plan || 'free').trim().toLowerCase();
    const safeSpent = Math.max(0, Number.isFinite(spentUsd) ? spentUsd : 0);
    const capUsd = getEffectiveBudgetCapUsd(normalizedPlan, customCapUsd);
    if (normalizedPlan === 'free' || capUsd <= 0) {
        return {
            plan: normalizedPlan,
            capUsd: 0,
            spentUsd: safeSpent,
            remainingUsd: 0,
            ratioUsed: 1,
            mode: 'free_only',
            enableAgentTools: false,
            useFreeModel: true
        };
    }
    const ratioUsed = safeSpent / capUsd;
    const remainingUsd = Math.max(0, capUsd - safeSpent);
    if (safeSpent >= capUsd) {
        return {
            plan: normalizedPlan,
            capUsd,
            spentUsd: safeSpent,
            remainingUsd: 0,
            ratioUsed,
            mode: 'free_only',
            enableAgentTools: false,
            useFreeModel: true,
            warning: `Monthly AI budget reached ($${safeSpent.toFixed(2)}/$${capUsd.toFixed(2)}). Switched to free models for the rest of this cycle.`
        };
    }
    if (ratioUsed >= 0.75) {
        return {
            plan: normalizedPlan,
            capUsd,
            spentUsd: safeSpent,
            remainingUsd,
            ratioUsed,
            mode: 'lite',
            enableAgentTools: false,
            useFreeModel: false,
            warning: `Approaching monthly AI budget ($${safeSpent.toFixed(2)}/$${capUsd.toFixed(2)}). Switched to lite mode (Tier 2 tool loops paused).`
        };
    }
    return {
        plan: normalizedPlan,
        capUsd,
        spentUsd: safeSpent,
        remainingUsd,
        ratioUsed,
        mode: 'full',
        enableAgentTools: true,
        useFreeModel: false
    };
}
// Lightweight in-memory monthly spend ledger (safe zero-migration fallback until
// a staging/prod DB column is added to user_consumption).
const monthlySpendLedger = new Map();
function spendKey(githubId, date = new Date()) {
    const ym = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    return `${githubId}:${ym}`;
}
function getUserSpentUsd(githubId, date) {
    return monthlySpendLedger.get(spendKey(githubId, date)) ?? 0;
}
function recordUserSpend(githubId, costUsd, date) {
    if (!Number.isFinite(costUsd) || costUsd <= 0) {
        return getUserSpentUsd(githubId, date);
    }
    const key = spendKey(githubId, date);
    const next = (monthlySpendLedger.get(key) ?? 0) + costUsd;
    monthlySpendLedger.set(key, next);
    return next;
}
function resetUserSpend(githubId, date) {
    monthlySpendLedger.delete(spendKey(githubId, date));
}
function clearAllSpendLedger() {
    monthlySpendLedger.clear();
}
//# sourceMappingURL=budget.js.map