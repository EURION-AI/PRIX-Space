"use strict";
/**
 * Auto-Fix Quota Management System
 *
 * Tracks auto-fix usage per repository and enforces plan-based limits.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.getUpgradeMessage = exports.resetAutoFixQuota = exports.incrementAutoFixUsage = exports.hasAutoFixQuota = exports.getAutoFixQuota = exports.AUTO_FIX_LIMITS = void 0;
// Plan limits
exports.AUTO_FIX_LIMITS = {
    free: 5,
    base: 75,
    pro: 200
};
// In-memory storage for quota tracking (in production, this would be a database)
const quotaCache = new Map();
/**
 * Get the current month in YYYY-MM format
 */
function getCurrentMonth() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}
/**
 * Get or create usage record for a repository
 */
function getUsageRecord(repoFullName) {
    const month = getCurrentMonth();
    const key = `${repoFullName}:${month}`;
    if (!quotaCache.has(key)) {
        quotaCache.set(key, {
            repoFullName,
            month,
            used: 0
        });
    }
    return quotaCache.get(key);
}
/**
 * Get quota information for a repository
 */
const getAutoFixQuota = (repoFullName, tier = 'base') => {
    const record = getUsageRecord(repoFullName);
    const limit = exports.AUTO_FIX_LIMITS[tier];
    const remaining = Math.max(0, limit - record.used);
    // Calculate reset date (first day of next month)
    const now = new Date();
    const resetDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return {
        used: record.used,
        limit,
        remaining,
        resetDate: resetDate.toISOString()
    };
};
exports.getAutoFixQuota = getAutoFixQuota;
/**
 * Check if a repository has remaining auto-fix quota
 */
const hasAutoFixQuota = (repoFullName, tier = 'base') => {
    const quota = (0, exports.getAutoFixQuota)(repoFullName, tier);
    return quota.remaining > 0;
};
exports.hasAutoFixQuota = hasAutoFixQuota;
/**
 * Increment auto-fix usage for a repository
 */
const incrementAutoFixUsage = (repoFullName, tier = 'base') => {
    const record = getUsageRecord(repoFullName);
    const limit = exports.AUTO_FIX_LIMITS[tier];
    if (record.used >= limit) {
        return {
            success: false,
            quota: (0, exports.getAutoFixQuota)(repoFullName, tier)
        };
    }
    record.used++;
    return {
        success: true,
        quota: (0, exports.getAutoFixQuota)(repoFullName, tier)
    };
};
exports.incrementAutoFixUsage = incrementAutoFixUsage;
/**
 * Reset quota (for testing or manual override)
 */
const resetAutoFixQuota = (repoFullName) => {
    const month = getCurrentMonth();
    const key = `${repoFullName}:${month}`;
    quotaCache.delete(key);
};
exports.resetAutoFixQuota = resetAutoFixQuota;
/**
 * Get upgrade message when quota is exceeded
 */
const getUpgradeMessage = (tier) => {
    const nextTier = tier === 'free' ? 'base' : tier === 'base' ? 'pro' : null;
    const nextLimit = nextTier ? exports.AUTO_FIX_LIMITS[nextTier] : null;
    let message = `## ⚡ Auto Fix Limit Reached\n\nYou've used all automated fix requests available in your current plan (${tier}).`;
    if (nextTier && nextLimit) {
        message += `\n\nUpgrade to **${nextTier}** (${nextLimit} fixes/month) to continue using PRIX AI automated fixes.`;
    }
    return message;
};
exports.getUpgradeMessage = getUpgradeMessage;
//# sourceMappingURL=auto-fix-quota.js.map