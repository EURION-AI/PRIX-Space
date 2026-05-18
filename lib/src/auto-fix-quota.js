"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getUpgradeMessage = exports.resetAutoFixQuota = exports.incrementAutoFixUsage = exports.hasAutoFixQuota = exports.getAutoFixQuota = exports.AUTO_FIX_LIMITS = void 0;
const supabase_1 = require("./supabase");
exports.AUTO_FIX_LIMITS = {
    free: 5,
    base: 75,
    pro: 200
};
function getCurrentMonth() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}
function nextMonthResetDate() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString();
}
const getAutoFixQuota = async (repoFullName, tier = 'base') => {
    const month = getCurrentMonth();
    const limit = exports.AUTO_FIX_LIMITS[tier];
    const result = await supabase_1.db.query(`SELECT used FROM quota_usage
     WHERE repo_full_name = $1 AND month = $2`, [repoFullName, month]);
    const used = result.rows[0]?.used ?? 0;
    const remaining = Math.max(0, limit - used);
    return {
        used,
        limit,
        remaining,
        resetDate: nextMonthResetDate()
    };
};
exports.getAutoFixQuota = getAutoFixQuota;
const hasAutoFixQuota = async (repoFullName, tier = 'base') => {
    const quota = await (0, exports.getAutoFixQuota)(repoFullName, tier);
    return quota.remaining > 0;
};
exports.hasAutoFixQuota = hasAutoFixQuota;
const incrementAutoFixUsage = async (repoFullName, tier = 'base') => {
    const month = getCurrentMonth();
    const limit = exports.AUTO_FIX_LIMITS[tier];
    const current = await supabase_1.db.query(`SELECT used FROM quota_usage
     WHERE repo_full_name = $1 AND month = $2`, [repoFullName, month]);
    const used = current.rows[0]?.used ?? 0;
    if (used >= limit) {
        return {
            success: false,
            quota: await (0, exports.getAutoFixQuota)(repoFullName, tier)
        };
    }
    await supabase_1.db.query(`INSERT INTO quota_usage (repo_full_name, month, used)
     VALUES ($1, $2, 1)
     ON CONFLICT (repo_full_name, month)
     DO UPDATE SET used = quota_usage.used + 1`, [repoFullName, month]);
    return {
        success: true,
        quota: await (0, exports.getAutoFixQuota)(repoFullName, tier)
    };
};
exports.incrementAutoFixUsage = incrementAutoFixUsage;
const resetAutoFixQuota = async (repoFullName) => {
    const month = getCurrentMonth();
    await supabase_1.db.query(`DELETE FROM quota_usage WHERE repo_full_name = $1 AND month = $2`, [repoFullName, month]);
};
exports.resetAutoFixQuota = resetAutoFixQuota;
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