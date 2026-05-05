"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyEligibility = verifyEligibility;
exports.logAuditCompletion = logAuditCompletion;
const supabase_1 = require("./supabase");
/**
 * Verifies if a repository audit should proceed based on user plan and selection.
 * Implements "on-the-fly" monthly PR count reset.
 *
 * @param githubId The GitHub ID of the repository owner
 * @param repoFullName Full name of the repository (e.g. "owner/repo")
 * @param isPrivate Whether the repository is private
 */
async function verifyEligibility(githubId, repoFullName, isPrivate) {
    const currentMonth = new Date().getMonth() + 1; // 1-12
    // 1. Fetch user data
    const userRes = await supabase_1.db.query('SELECT plan, selected_repos, prs_reviewed, monthly_prs_reviewed, last_reset_month FROM users WHERE github_id = $1', [githubId]);
    if (userRes.rowCount === 0) {
        return {
            eligible: false,
            reason: 'User not found in database.',
            plan: 'none'
        };
    }
    let { plan, selected_repos, prs_reviewed, monthly_prs_reviewed, last_reset_month } = userRes.rows[0];
    // Initialize defaults if null
    plan = plan || 'free';
    selected_repos = selected_repos || [];
    monthly_prs_reviewed = monthly_prs_reviewed || 0;
    // 2. On-the-fly monthly reset check
    if (last_reset_month !== currentMonth) {
        console.log(`[ELIGIBILITY] Resetting monthly PR count for user ${githubId} (${last_reset_month} -> ${currentMonth})`);
        await supabase_1.db.query('UPDATE users SET monthly_prs_reviewed = 0, last_reset_month = $1 WHERE github_id = $2', [currentMonth, githubId]);
        monthly_prs_reviewed = 0;
    }
    // 3. Safety Check 1: Repository Selection
    const isSelected = Array.isArray(selected_repos) && selected_repos.includes(repoFullName);
    if (!isSelected) {
        return {
            eligible: false,
            reason: `Repository '${repoFullName}' is not selected for auditing.`,
            plan
        };
    }
    // 4. Safety Check 2: Free Tier Monthly Limit
    if (plan === 'free' && monthly_prs_reviewed >= 5) {
        return {
            eligible: false,
            reason: 'Free tier monthly limit (5 PRs) reached.',
            plan,
            prsUsed: monthly_prs_reviewed,
            prsLimit: 5
        };
    }
    // 5. Safety Check 3: Public Repo Check for Free Tier
    if (plan === 'free' && isPrivate) {
        return {
            eligible: false,
            reason: 'Private repositories require a Pro or Max plan.',
            plan
        };
    }
    return {
        eligible: true,
        plan,
        prsUsed: monthly_prs_reviewed,
        prsLimit: plan === 'free' ? 5 : undefined
    };
}
/**
 * Logs the completion of an audit and increments usage counters.
 */
async function logAuditCompletion(githubId, repoName, prNumber) {
    // Use a transaction to ensure atomicity
    const client = await supabase_1.db.getPool().connect();
    try {
        await client.query('BEGIN');
        // 1. Increment usage counters in users table
        await client.query('UPDATE users SET prs_reviewed = prs_reviewed + 1, monthly_prs_reviewed = monthly_prs_reviewed + 1 WHERE github_id = $1', [githubId]);
        // 2. Insert into audit_logs table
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