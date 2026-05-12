"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyEligibility = verifyEligibility;
exports.incrementConsumption = incrementConsumption;
exports.logAuditCompletion = logAuditCompletion;
const supabase_1 = require("./supabase");
/**
 * Verifies if a repository action should proceed based on user plan and consolidated consumption.
 * Implements "on-the-fly" reset based on the user's specific billing day.
 */
async function verifyEligibility(githubId, repoFullName, isPrivate) {
    const now = new Date();
    const currentMonth = now.getMonth() + 1;
    const currentYear = now.getFullYear();
    // 1. Fetch user and consumption data with a JOIN
    const userRes = await supabase_1.db.query(`SELECT 
      u.plan, u.selected_repos, u.billing_day, u.usage_limit_cap,
      c.monthly_grand_total, c.last_reset_at
     FROM users u
     LEFT JOIN user_consumption c ON u.github_id = c.github_id
     WHERE u.github_id = $1`, [githubId]);
    if (userRes.rowCount === 0) {
        return {
            eligible: false,
            reason: 'User not found in database.',
            plan: 'none'
        };
    }
    const userData = userRes.rows[0];
    let { plan, selected_repos, billing_day, usage_limit_cap, monthly_grand_total, last_reset_at } = userData;
    // Initialize defaults
    plan = plan || 'free';
    selected_repos = selected_repos || [];
    billing_day = billing_day || 1;
    usage_limit_cap = usage_limit_cap || 10;
    monthly_grand_total = monthly_grand_total || 0;
    // 2. On-the-fly billing cycle reset check
    // Check if we have entered a new billing period
    const lastReset = last_reset_at ? new Date(last_reset_at) : new Date(0);
    const isNewBillingPeriod = now.getFullYear() > lastReset.getFullYear() ||
        (now.getMonth() > lastReset.getMonth() && now.getDate() >= billing_day);
    if (isNewBillingPeriod) {
        console.log(`[ELIGIBILITY] Resetting billing period for user ${githubId} (Last reset: ${lastReset.toISOString()})`);
        await supabase_1.db.query(`UPDATE user_consumption 
       SET prs_reviewed_monthly = 0, 
           auto_prs_monthly = 0, 
           issues_planned_monthly = 0, 
           monthly_grand_total = 0,
           last_reset_at = NOW()
       WHERE github_id = $1`, [githubId]);
        monthly_grand_total = 0;
    }
    // 3. Repository Selection Check
    const isSelected = Array.isArray(selected_repos) && selected_repos.includes(repoFullName);
    if (!isSelected) {
        return {
            eligible: false,
            reason: `Repository '${repoFullName}' is not selected for auditing.`,
            plan
        };
    }
    // 4. Consolidated Consumption Cap Check (Grand Total)
    if (monthly_grand_total >= usage_limit_cap) {
        return {
            eligible: false,
            reason: `Monthly usage limit (${usage_limit_cap} units) reached.`,
            plan,
            usageUsed: monthly_grand_total,
            usageLimit: usage_limit_cap
        };
    }
    // 5. Private Repo Check for Free Tier
    if (plan === 'free' && isPrivate) {
        return {
            eligible: false,
            reason: 'Private repositories require a Pro or Starter plan.',
            plan
        };
    }
    return {
        eligible: true,
        plan,
        usageUsed: monthly_grand_total,
        usageLimit: usage_limit_cap
    };
}
/**
 * Increments a specific consumption metric and the grand total atomically.
 * Types:
 * - 'review': Standard PR review
 * - 'fix': Automated PR fix (!prix fix)
 * - 'plan': Implementation plan (!prix plan)
 */
async function incrementConsumption(githubId, type) {
    const columnMap = {
        review: { monthly: 'prs_reviewed_monthly', total: 'prs_reviewed_total' },
        fix: { monthly: 'auto_prs_monthly', total: 'auto_prs_total' },
        plan: { monthly: 'issues_planned_monthly', total: 'issues_planned_total' }
    };
    const { monthly, total } = columnMap[type];
    // Atomic update of both specific counters and the grand total
    await supabase_1.db.query(`UPDATE user_consumption 
     SET ${monthly} = ${monthly} + 1,
         ${total} = ${total} + 1,
         monthly_grand_total = monthly_grand_total + 1,
         updated_at = NOW()
     WHERE github_id = $1`, [githubId]);
    // Sync back to users table for legacy compatibility if needed
    if (type === 'review') {
        await supabase_1.db.query('UPDATE users SET prs_reviewed = prs_reviewed + 1, monthly_prs_reviewed = monthly_prs_reviewed + 1 WHERE github_id = $1', [githubId]);
    }
}
/**
 * Legacy wrapper for audit logging
 */
async function logAuditCompletion(githubId, repoName, prNumber) {
    const client = await supabase_1.db.getPool().connect();
    try {
        await client.query('BEGIN');
        // Increment usage
        await incrementConsumption(githubId, 'review');
        // Insert audit log
        await client.query('INSERT INTO audit_logs (github_id, repo_name, pr_number) VALUES ($1, $2, $3)', [githubId, repoName, prNumber]);
        await client.query('COMMIT');
    }
    catch (e) {
        await client.query('ROLLBACK');
        throw e;
    }
    finally {
        client.release();
    }
}
//# sourceMappingURL=eligibility.js.map