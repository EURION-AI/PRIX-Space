import {db} from './supabase'
import {evaluateBudgetMode, recordUserSpend, type BudgetEvaluation} from './budget'
import {currentAccount} from './period'
import {withTransaction} from './billing/ledger'
import {als} from './context'

export type OperationType = 'review' | 'fix' | 'plan'
export type AuditOperationType = OperationType | 'merge'

export interface AuditMetrics {
  operationType?: AuditOperationType
  modelUsed?: string | null
  tokensUsed?: number
  costUsd?: number
  durationMs?: number
}

export interface EligibilityResult {
  period?: number
  eligible: boolean
  reason?: string
  plan: string
  usageUsed?: number
  usageLimit?: number
  prsUsed?: number
  dailyUsed?: number
  dailyLimit?: number
  warning?: string
  budget?: BudgetEvaluation
}

const UPGRADE_LINK = 'https://www.prixai.xyz/dashboard/settings/billing'
const AFFILIATE_LINK = 'https://www.prixai.xyz/affiliate'
const FEEDBACK_LINK = 'https://www.prixai.xyz/feedback'
const SUPPORT_EMAIL = 'support@prixai.xyz'

export async function verifyEligibility(
  githubId: number,
  repoFullName: string,
  isPrivate: boolean,
  operationType: OperationType = 'review',
  executor: any = db,
  lock = false,
  installationId?: number
): Promise<EligibilityResult> {
  const d = await currentAccount(githubId, executor, lock)
  const decision = evaluateAccount(d, repoFullName, isPrivate, operationType, lock, installationId)
  if (decision.eligible) decision.period = new Date(d.last_reset_at).getTime()
  return decision
}
// Read repository entitlements without consuming AI quota.
export async function canAccessSelectedRepo(
  repo: {owner: {id: number; type: string}; full_name: string; private: boolean},
  installationId: number
) {
  if (repo.owner.type !== 'User' || !installationId) return false
  return withTransaction(async client => {
    const account = await currentAccount(repo.owner.id, client, true)
    return evaluateAccount(
      account,
      repo.full_name,
      repo.private,
      'access',
      true,
      installationId
    ).eligible
  })
}
function evaluateAccount(
  d: any,
  repoFullName: string,
  isPrivate: boolean,
  operationType: OperationType | 'access',
  lock: boolean,
  installationId?: number
): EligibilityResult {
  if (!d || !d.last_reset_at || d.installation_status === 'suspended')
    return {eligible: false, plan: 'none', reason: 'Account unavailable'}
  if (
    lock &&
    (!installationId ||
      Number(d.github_installation_id) !== installationId ||
      d.installation_status !== 'connected')
  )
    return {eligible: false, plan: d.plan, reason: 'Reconnect your personal installation.'}
  const {
    plan,
    monthly_grand_total,
    prs_reviewed_daily,
    prs_reviewed_monthly,
    auto_prs_monthly,
    issues_planned_monthly
  } = d
  const selected_repos = Array.isArray(d.selected_repos) ? d.selected_repos : []
  if (!(plan === 'free' ? selected_repos.slice(0, 5) : selected_repos).includes(repoFullName)) {
    return {eligible: false, reason: `Repository '${repoFullName}' is not selected for auditing.`, plan}
  }

  // Private Repo Check
  if (isPrivate && (plan === 'free' || plan === 'starter')) {
    return {eligible: false, reason: 'Private repositories require Pro or higher.', plan}
  }

  if (operationType === 'access') {
    return {eligible: ['free', 'starter', 'pro', 'pro_plus', 'team'].includes(plan), plan}
  }

  // ─── FREE TIER ───────────────────────────────────────────────
  if (plan === 'free') {
    if (operationType === 'plan') {
      if (issues_planned_monthly >= 3) {
        return {
          eligible: false,
          plan,
          reason: `❌ **Issue Planning Limit Reached**\n\nYou've used all ${issues_planned_monthly}/3 issue plans this month.\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Earn 1 Free Month of Starter or Pro** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
          usageUsed: issues_planned_monthly,
          usageLimit: 3
        }
      }
      return {eligible: true, plan, usageUsed: issues_planned_monthly, usageLimit: 3}
    }

    if (operationType === 'fix') {
      if (auto_prs_monthly >= 3) {
        return {
          eligible: false,
          plan,
          reason: `❌ **Auto Fix Limit Reached**\n\nYou've used all ${auto_prs_monthly}/3 auto fixes this month.\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Earn 1 Free Month of Starter or Pro** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
          usageUsed: auto_prs_monthly,
          usageLimit: 3
        }
      }
      return {eligible: true, plan, usageUsed: auto_prs_monthly, usageLimit: 3}
    }

    // review
    if (prs_reviewed_daily >= 5) {
      return {
        eligible: false,
        plan,
        reason: `❌ **Daily Review Limit Reached**\n\nYou've hit your daily limit of 5 PR reviews. Come back tomorrow!\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Earn 1 Free Month of Starter or Pro** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
        dailyUsed: prs_reviewed_daily,
        dailyLimit: 5
      }
    }
    if (prs_reviewed_monthly >= 15) {
      return {
        eligible: false,
        plan,
        reason: `❌ **Monthly Review Limit Reached**\n\nYou've used ${prs_reviewed_monthly}/15 reviews this month.\n\n🚀 **Upgrade to Starter or Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})\n🎁 **Earn 1 Free Month of Starter or Pro** through our Affiliate Program → [${AFFILIATE_LINK}](${AFFILIATE_LINK})`,
        usageUsed: prs_reviewed_monthly,
        usageLimit: 15
      }
    }
    return {
      eligible: true,
      plan,
      usageUsed: prs_reviewed_monthly,
      usageLimit: 15,
      dailyUsed: prs_reviewed_daily,
      dailyLimit: 5
    }
  }

  // ─── STARTER TIER ────────────────────────────────────────────
  if (plan === 'starter') {
    if (operationType === 'plan') {
      if (issues_planned_monthly >= 50) {
        return {
          eligible: false,
          plan,
          reason: `❌ **Issue Planning Limit Reached**\n\nYou've used ${issues_planned_monthly}/50 issue plans this month.\n\n🚀 **Upgrade to Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})`,
          usageUsed: issues_planned_monthly,
          usageLimit: 50
        }
      }
      return {eligible: true, plan, usageUsed: issues_planned_monthly, usageLimit: 50}
    }
    // review or fix
    const combined = prs_reviewed_monthly + auto_prs_monthly
    if (combined >= 400) {
      return {
        eligible: false,
        plan,
        reason: `❌ **PR Review / Auto Fix Limit Reached**\n\nYou've used ${combined}/400 combined reviews and fixes this month.\n\n🚀 **Upgrade to Pro** → [${UPGRADE_LINK}](${UPGRADE_LINK})`,
        usageUsed: combined,
        usageLimit: 400
      }
    }
    const spentUsd = Number(d.ai_spend_usd) + Number(d.ai_reserved_usd)
    const starterBudget = evaluateBudgetMode(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null)
    return {
      eligible: true,
      plan,
      usageUsed: combined,
      usageLimit: 400,
      budget: starterBudget,
      warning: starterBudget.warning
    }
  }

  // ─── PRO TIER ────────────────────────────────────────────────
  if (plan === 'pro') {
    if (monthly_grand_total >= 1000) {
      return {
        eligible: false,
        plan,
        reason: `❌ **Rate Limited**\n\nYou are rate limited for abuse or spam. If you think this is a mistake, please contact us at [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL}) or visit [${FEEDBACK_LINK}](${FEEDBACK_LINK})`,
        usageUsed: monthly_grand_total,
        usageLimit: 1000
      }
    }
    const spentUsd = Number(d.ai_spend_usd) + Number(d.ai_reserved_usd)
    const proBudget = evaluateBudgetMode(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null)
    let warning: string | undefined = proBudget.warning
    if (monthly_grand_total >= 800) {
      warning = `⚠️ We are detecting very high usage from your account. Please prevent abuse to avoid getting rate limited.`
    }
    return {
      eligible: true,
      plan,
      usageUsed: monthly_grand_total,
      usageLimit: 1000,
      warning,
      budget: proBudget
    }
  }

  // ─── PRO+ TIER ───────────────────────────────────────────────
  if (plan === 'pro_plus') {
    if (monthly_grand_total >= 1500) {
      return {
        eligible: false,
        plan,
        reason: `❌ **Rate Limited**\n\nYou have reached your Pro+ monthly allowance of 1500 operations. Contact [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL}) or upgrade to Team.`,
        usageUsed: monthly_grand_total,
        usageLimit: 1500
      }
    }
    const spentUsd = Number(d.ai_spend_usd) + Number(d.ai_reserved_usd)
    const proPlusBudget = evaluateBudgetMode(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null)
    return {
      eligible: true,
      plan,
      usageUsed: monthly_grand_total,
      usageLimit: 1500,
      warning: proPlusBudget.warning,
      budget: proPlusBudget
    }
  }

  // ─── TEAM TIER ───────────────────────────────────────────────
  if (plan === 'team') {
    if (monthly_grand_total >= 3000) {
      return {
        eligible: false,
        plan,
        reason: `❌ **Rate Limited**\n\nYou have reached your Team monthly allowance of 3000 operations. Contact [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL}) for custom capacity.`,
        usageUsed: monthly_grand_total,
        usageLimit: 3000
      }
    }
    const spentUsd = Number(d.ai_spend_usd) + Number(d.ai_reserved_usd)
    const teamBudget = evaluateBudgetMode(plan, spentUsd, Number(d.ai_budget_cap_usd || 0) || null)
    return {
      eligible: true,
      plan,
      usageUsed: monthly_grand_total,
      usageLimit: 3000,
      warning: teamBudget.warning,
      budget: teamBudget
    }
  }

  return {eligible: false, plan, reason: 'Unsupported tier'}
}

// Serialize admission per owner, then release the lock before doing any external work.
export class DuplicateTestRequest extends Error {}
export async function admit(
  context: any,
  type: OperationType,
  forced = false,
  expectedPlan?: string,
  testCommentId?: number,
  requestKind: 'test'|'fix'='test'
) {
  const repo = context.payload.repository
  const id = Number(repo.owner.id)
  const store = als.getStore()
  if (!store || repo.owner.type === 'Organization')
    throw new Error('Personal installation required')
  const admitted = await withTransaction(async client => {
    if (testCommentId !== undefined) {
      if (type !== 'fix' || !Number.isSafeInteger(testCommentId) || testCommentId <= 0)
        throw Error('Invalid test request')
      // Serialize before acquiring a foreign-key lock on the owner row.
      await client.query('SELECT github_id FROM users WHERE github_id=$1 FOR UPDATE', [id])
      const claim = await client.query(
        `INSERT INTO audit_logs(github_id,repo_name,pr_number,operation_type,test_comment_id)
         VALUES ($1,$2,$3,$5,$4) ON CONFLICT DO NOTHING RETURNING id`,
        [id, repo.full_name, context.payload.issue.number, testCommentId,requestKind]
      )
      if (!claim.rows.length) throw new DuplicateTestRequest()
    }
    const result = await verifyEligibility(
      id,
      repo.full_name,
      repo.private,
      type,
      client,
      true,
      Number(context.payload.installation?.id)
    )
    if (
      !result.eligible ||
      (expectedPlan && expectedPlan !== result.plan) ||
      (forced && !['pro', 'pro_plus', 'team'].includes(result.plan))
    )
      throw new Error(result.reason || 'Operation denied')
    await incrementConsumption(id, type, client)
    return {plan: result.plan, period: result.period!}
  })
  store.meter = {
    id,
    tokens: 0,
    cost: 0,
    model: '',
    ...admitted,
    repoName: repo.full_name,
    installationId: Number(context.payload.installation.id)
  }
  return admitted.plan
}
export async function incrementConsumption(
  githubId: number,
  type: AuditOperationType,
  client?: {query: (text: string, params?: any[]) => Promise<any>},
  metrics?: AuditMetrics
): Promise<void> {
  const executor = client || db
  const columnMap = {
    review: {monthly: 'prs_reviewed_monthly', total: 'prs_reviewed_total'},
    fix: {monthly: 'auto_prs_monthly', total: 'auto_prs_total'},
    merge: {monthly: 'auto_prs_monthly', total: 'auto_prs_total'},
    plan: {monthly: 'issues_planned_monthly', total: 'issues_planned_total'}
  }

  const {monthly, total} = columnMap[type]
  const costUsd = Math.max(0, Number(metrics?.costUsd ?? 0))
  const tokensUsed = Math.max(0, Math.round(Number(metrics?.tokensUsed ?? 0)))

  await executor.query(
    `UPDATE user_consumption
     SET ${monthly} = ${monthly} + 1,
         ${total} = ${total} + 1,
         monthly_grand_total = monthly_grand_total + 1,
       prs_reviewed_daily = prs_reviewed_daily + ${type === 'review' ? 1 : 0},
         ai_spend_usd = COALESCE(ai_spend_usd, 0) + $2,
         ai_tokens_monthly = COALESCE(ai_tokens_monthly, 0) + $3,
         updated_at = NOW()
     WHERE github_id = $1`,
    [githubId, costUsd, tokensUsed]
  )

  if (costUsd > 0) {
    recordUserSpend(githubId, costUsd)
  }
}

export async function resetUserConsumption(githubId: number): Promise<void> {
  await db.query(
    `UPDATE user_consumption
     SET prs_reviewed_monthly = 0, auto_prs_monthly = 0, issues_planned_monthly = 0,
         monthly_grand_total = 0, prs_reviewed_daily = 0,
         ai_spend_usd = 0, ai_tokens_monthly = 0,
         last_reset_at = NOW(), last_daily_reset = NOW(),
         updated_at = NOW()
     WHERE github_id = $1`,
    [githubId]
  )
}

export async function logAuditCompletion(
  githubId: number,
  repoName: string,
  prNumber: number,
  metrics?: AuditMetrics
): Promise<void> {
  const operationType: AuditOperationType = metrics?.operationType ?? 'review'
  const modelUsed = metrics?.modelUsed ?? null
  const tokensUsed = Math.max(0, Math.round(Number(metrics?.tokensUsed ?? 0)))
  const costUsd = Math.max(0, Number(metrics?.costUsd ?? 0))
  const durationMs =
    metrics?.durationMs !== undefined ? Math.max(0, Math.round(Number(metrics.durationMs))) : null

  const client = await db.getPool().connect()
  try {
    await client.query('BEGIN')
    if (!als.getStore()?.meter)
      await incrementConsumption(githubId, operationType, client, {
        ...metrics,
        costUsd,
        tokensUsed
      })
    await client.query(
      `INSERT INTO audit_logs (
         github_id, repo_name, pr_number,
         operation_type, model_used, tokens_used, cost_usd, duration_ms
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [githubId, repoName, prNumber, operationType, modelUsed, tokensUsed, costUsd, durationMs]
    )
    await client.query('COMMIT')
  } catch (e) {
    await client.query('ROLLBACK')
    throw e
  } finally {
    client.release()
  }
}
