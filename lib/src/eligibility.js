"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyEligibility = verifyEligibility;
exports.incrementConsumption = incrementConsumption;
exports.resetUserConsumption = resetUserConsumption;
exports.logAuditCompletion = logAuditCompletion;
const supabase_1 = require("./supabase");
const budget_1 = require("./budget");
const ledger_1 = require("./billing/ledger");
const UPGRADE_LINK = 'https://www.prixai.xyz/dashboard/settings/billing';
const AFFILIATE_LINK = 'https://www.prixai.xyz/affiliate';
const FEEDBACK_LINK = 'https://www.prixai.xyz/feedback';
const SUPPORT_EMAIL = 'support@prixai.xyz';
async function verifyEligibility(githubId, repoFullName, isPrivate, operationType) {
    const now = new Date();
    const userRes = await supabase_1.db.query(`SELECT 
      u.plan, u.selected_repos, u.billing_day, u.usage_limit_cap, u.ai_budget_cap_usd,
      u.plan_expires_at, u.queued_plan, u.subscription_status,
      c.monthly_grand_total, c.last_reset_at,
      c.prs_reviewed_daily, c.last_daily_reset,
      c.prs_reviewed_monthly, c.auto_prs_monthly, c.issues_planned_monthly,
      c.ai_spend_usd
     FROM users u
     LEFT JOIN user_consumption c ON u.github_id = c.github_id
     WHERE u.github_id = $1`, [githubId]);
    if (userRes.rowCount === 0) {
        return { eligible: false, reason: 'User not found in database.', plan: 'none' };
    }
    const d = userRes.rows[0];
    let plan = d.plan || 'free';
    // Enforce plan expiry even if the user never refreshes the web dashboard
    if (d.plan_expires_at && new Date(d.plan_expires_at) <= now && plan !== 'free') {
        const updated = await (0, ledger_1.applyPlanExpiry)(githubId, d.queued_plan);
        plan = updated?.plan || 'free';
        d.ai_budget_cap_usd = updated?.ai_budget_cap_usd ?? 0;
    }
    const selected_repos = d.selected_repos || [];
    const billing_day = d.billing_day || 1;
    let monthly_grand_total = d.monthly_grand_total || 0;
    let prs_reviewed_daily = d.prs_reviewed_daily || 0;
    const prs_reviewed_monthly = d.prs_reviewed_monthly || 0;
    const auto_prs_monthly = d.auto_prs_monthly || 0;
    const issues_planned_monthly = d.issues_planned_monthly || 0;
    // Billing cycle reset check
    const lastReset = d.last_reset_at ? new Date(d.last_reset_at) : new Date(0);
    const nextBillingDate = new Date(lastReset);
    nextBillingDate.setDate(billing_day);
    if (nextBillingDate <= lastReset) {
        nextBillingDate.setMonth(nextBillingDate.getMonth() + 1);
    }
    if (now >= nextBillingDate) {
        console.log(`[ELIGIBILITY] Resetting billing period for user ${githubId}`);
        await supabase_1.db.query(`UPDATE user_consumption 
       SET prs_reviewed_monthly = 0, auto_prs_monthly = 0, issues_planned_monthly = 0,
           monthly_grand_total = 0, prs_reviewed_daily = 0,
           ai_spend_usd = 0, ai_tokens_monthly = 0,
           last_reset_at = NOW(), last_daily_reset = NOW()
       WHERE github_id = $1`, [githubId]);
        monthly_grand_total = 0;
        prs_reviewed_daily = 0;
    }
    // Daily reset check (only for free tier)
    const lastDailyReset = d.last_daily_reset ? new Date(d.last_daily_reset) : new Date(0);
    if (plan === 'free' && now.toDateString() !== lastDailyReset.toDateString()) {
        await supabase_1.db.query(`UPDATE user_consumption SET prs_reviewed_daily = 0, last_daily_reset = NOW() WHERE github_id = $1`, [githubId]);
        prs_reviewed_daily = 0;
    }
    // Repository Selection Check
    if (!Array.isArray(selected_repos) || !selected_repos.includes(repoFullName)) {
        return { eligible: false, reason: `Repository '${repoFullName}' is not selected for auditing.`, plan };
    }
    // Private Repo Check
    if (isPrivate && plan === 'free') {
        return { eligible: false, reason: 'Private repositories require a Starter or Pro plan.', plan };
    }
    // ─── FREE TIER ───────────────────────────────────────────────
    if (plan === 'free') {
        if (operationType === 'plan') {
            if (issues_planned_monthly >= 3) {
                return {
                    eligible: false, plan,
                    reason: `❌ **Issue Planning Limit Reached**\n\nYou've used all ${issues_planned_monthly}/3 issue plans this month.\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Get PRIX Free Forever** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
                    usageUsed: issues_planned_monthly, usageLimit: 3
                };
            }
            return { eligible: true, plan, usageUsed: issues_planned_monthly, usageLimit: 3 };
        }
        if (operationType === 'fix') {
            if (auto_prs_monthly >= 3) {
                return {
                    eligible: false, plan,
                    reason: `❌ **Auto Fix Limit Reached**\n\nYou've used all ${auto_prs_monthly}/3 auto fixes this month.\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Get PRIX Free Forever** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
                    usageUsed: auto_prs_monthly, usageLimit: 3
                };
            }
            return { eligible: true, plan, usageUsed: auto_prs_monthly, usageLimit: 3 };
        }
        // review
        if (prs_reviewed_daily >= 5) {
            return {
                eligible: false, plan,
                reason: `❌ **Daily Review Limit Reached**\n\nYou've hit your daily limit of 5 PR reviews. Come back tomorrow!\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Get PRIX Free Forever** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
                dailyUsed: prs_reviewed_daily, dailyLimit: 5
            };
        }
        if (monthly_grand_total >= 15) {
            return {
                eligible: false, plan,
                reason: `❌ **Monthly Review Limit Reached**\n\nYou've used ${monthly_grand_total}/15 reviews this month.\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Get PRIX Free Forever** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
                usageUsed: monthly_grand_total, usageLimit: 15
            };
        }
        return { eligible: true, plan, usageUsed: monthly_grand_total, usageLimit: 15, dailyUsed: prs_reviewed_daily, dailyLimit: 5 };
    }
    // ─── STARTER TIER ────────────────────────────────────────────
    if (plan === 'starter') {
        if (operationType === 'plan') {
            if (issues_planned_monthly >= 50) {
                return {
                    eligible: false, plan,
                    reason: `❌ **Issue Planning Limit Reached**\n\nYou've used ${issues_planned_monthly}/50 issue plans this month.\n\n🚀 **Upgrade to Pro** at just **\$2.99/mo** for unlimited usage → [${UPGRADE_LINK}](${UPGRADE_LINK})`,
                    usageUsed: issues_planned_monthly, usageLimit: 50
                };
            }
            return { eligible: true, plan, usageUsed: issues_planned_monthly, usageLimit: 50 };
        }
        // review or fix
        const combined = prs_reviewed_monthly + auto_prs_monthly;
        if (combined >= 400) {
            return {
                eligible: false, plan,
                reason: `❌ **PR Review / Auto Fix Limit Reached**\n\nYou've used ${combined}/400 combined reviews and fixes this month.\n\n🚀 **Upgrade to Pro** at just **\$2.99/mo** for unlimited usage → [${UPGRADE_LINK}](${UPGRADE_LINK})`,
                usageUsed: combined, usageLimit: 400
            };
        }
        if (isPrivate) {
            return { eligible: false, reason: 'Private repositories require a Pro plan.', plan };
        }
        const spentUsd = Math.max(Number(d.ai_spend_usd || 0), (0, budget_1.getUserSpentUsd)(githubId));
        const starterBudget = (0, budget_1.evaluateBudgetMode)(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null);
        return {
            eligible: true,
            plan,
            usageUsed: combined,
            usageLimit: 400,
            budget: starterBudget,
            warning: starterBudget.warning
        };
    }
    // ─── PRO TIER ────────────────────────────────────────────────
    if (plan === 'pro') {
        if (monthly_grand_total >= 1000) {
            return {
                eligible: false, plan,
                reason: `❌ **Rate Limited**\n\nYou are rate limited for abuse or spam. If you think this is a mistake, please contact us at [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL}) or visit [${FEEDBACK_LINK}](${FEEDBACK_LINK})`,
                usageUsed: monthly_grand_total, usageLimit: 1000
            };
        }
        const spentUsd = Math.max(Number(d.ai_spend_usd || 0), (0, budget_1.getUserSpentUsd)(githubId));
        const proBudget = (0, budget_1.evaluateBudgetMode)(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null);
        let warning = proBudget.warning;
        if (monthly_grand_total >= 800) {
            warning = `⚠️ We are detecting very high usage from your account. Please prevent abuse to avoid getting rate limited.`;
        }
        return {
            eligible: true,
            plan,
            usageUsed: monthly_grand_total,
            usageLimit: 1000,
            warning,
            budget: proBudget
        };
    }
    // ─── PRO+ TIER ───────────────────────────────────────────────
    if (plan === 'pro_plus') {
        if (monthly_grand_total >= 1500) {
            return {
                eligible: false, plan,
                reason: `❌ **Rate Limited**\n\nYou have reached your Pro+ monthly allowance of 1500 operations. Contact [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL}) or upgrade to Team.`,
                usageUsed: monthly_grand_total, usageLimit: 1500
            };
        }
        const spentUsd = Math.max(Number(d.ai_spend_usd || 0), (0, budget_1.getUserSpentUsd)(githubId));
        const proPlusBudget = (0, budget_1.evaluateBudgetMode)(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null);
        return {
            eligible: true,
            plan,
            usageUsed: monthly_grand_total,
            usageLimit: 1500,
            warning: proPlusBudget.warning,
            budget: proPlusBudget
        };
    }
    // ─── TEAM TIER ───────────────────────────────────────────────
    if (plan === 'team') {
        if (monthly_grand_total >= 3000) {
            return {
                eligible: false, plan,
                reason: `❌ **Rate Limited**\n\nYou have reached your Team monthly allowance of 3000 operations. Contact [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL}) for custom capacity.`,
                usageUsed: monthly_grand_total, usageLimit: 3000
            };
        }
        const spentUsd = Math.max(Number(d.ai_spend_usd || 0), (0, budget_1.getUserSpentUsd)(githubId));
        const teamBudget = (0, budget_1.evaluateBudgetMode)(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null);
        return {
            eligible: true,
            plan,
            usageUsed: monthly_grand_total,
            usageLimit: 3000,
            warning: teamBudget.warning,
            budget: teamBudget
        };
    }
    return { eligible: true, plan };
}
async function incrementConsumption(githubId, type, client, metrics) {
    const executor = client || supabase_1.db;
    const columnMap = {
        review: { monthly: 'prs_reviewed_monthly', total: 'prs_reviewed_total' },
        fix: { monthly: 'auto_prs_monthly', total: 'auto_prs_total' },
        plan: { monthly: 'issues_planned_monthly', total: 'issues_planned_total' }
    };
    const { monthly, total } = columnMap[type];
    const costUsd = Math.max(0, Number(metrics?.costUsd ?? 0));
    const tokensUsed = Math.max(0, Math.round(Number(metrics?.tokensUsed ?? 0)));
    await executor.query(`UPDATE user_consumption 
     SET ${monthly} = ${monthly} + 1,
         ${total} = ${total} + 1,
         monthly_grand_total = monthly_grand_total + 1,
         prs_reviewed_daily = prs_reviewed_daily + 1,
         ai_spend_usd = COALESCE(ai_spend_usd, 0) + $2,
         ai_tokens_monthly = COALESCE(ai_tokens_monthly, 0) + $3,
         updated_at = NOW()
     WHERE github_id = $1`, [githubId, costUsd, tokensUsed]);
    if (costUsd > 0) {
        (0, budget_1.recordUserSpend)(githubId, costUsd);
    }
}
async function resetUserConsumption(githubId) {
    await supabase_1.db.query(`UPDATE user_consumption
     SET prs_reviewed_monthly = 0, auto_prs_monthly = 0, issues_planned_monthly = 0,
         monthly_grand_total = 0, prs_reviewed_daily = 0,
         ai_spend_usd = 0, ai_tokens_monthly = 0,
         last_reset_at = NOW(), last_daily_reset = NOW(),
         updated_at = NOW()
     WHERE github_id = $1`, [githubId]);
}
async function logAuditCompletion(githubId, repoName, prNumber, metrics) {
    const operationType = metrics?.operationType ?? 'review';
    const modelUsed = metrics?.modelUsed ?? null;
    const tokensUsed = Math.max(0, Math.round(Number(metrics?.tokensUsed ?? 0)));
    const costUsd = Math.max(0, Number(metrics?.costUsd ?? 0));
    const durationMs = metrics?.durationMs !== undefined
        ? Math.max(0, Math.round(Number(metrics.durationMs)))
        : null;
    const client = await supabase_1.db.getPool().connect();
    try {
        await client.query('BEGIN');
        await incrementConsumption(githubId, operationType, client, {
            ...metrics,
            costUsd,
            tokensUsed
        });
        await client.query(`INSERT INTO audit_logs (
         github_id, repo_name, pr_number,
         operation_type, model_used, tokens_used, cost_usd, duration_ms
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
            githubId,
            repoName,
            prNumber,
            operationType,
            modelUsed,
            tokensUsed,
            costUsd,
            durationMs
        ]);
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