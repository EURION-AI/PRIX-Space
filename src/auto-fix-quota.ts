import {db} from './supabase'

export type PlanTier = 'free' | 'base' | 'pro'

export interface AutoFixQuota {
  used: number
  limit: number
  remaining: number
  resetDate: string
}

export interface AutoFixUsageRecord {
  repoFullName: string
  month: string
  used: number
}

export const AUTO_FIX_LIMITS: Record<PlanTier, number> = {
  free: 5,
  base: 75,
  pro: 200
}

function getCurrentMonth(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

function nextMonthResetDate(): string {
  const now = new Date()
  return new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString()
}

export const getAutoFixQuota = async (
  repoFullName: string,
  tier: PlanTier = 'base'
): Promise<AutoFixQuota> => {
  const month = getCurrentMonth()
  const limit = AUTO_FIX_LIMITS[tier]

  const result = await db.query(
    `SELECT used FROM quota_usage
     WHERE repo_full_name = $1 AND month = $2`,
    [repoFullName, month]
  )

  const used = result.rows[0]?.used ?? 0
  const remaining = Math.max(0, limit - used)

  return {
    used,
    limit,
    remaining,
    resetDate: nextMonthResetDate()
  }
}

export const hasAutoFixQuota = async (
  repoFullName: string,
  tier: PlanTier = 'base'
): Promise<boolean> => {
  const quota = await getAutoFixQuota(repoFullName, tier)
  return quota.remaining > 0
}

export const incrementAutoFixUsage = async (
  repoFullName: string,
  tier: PlanTier = 'base'
): Promise<{success: boolean; quota: AutoFixQuota}> => {
  const month = getCurrentMonth()
  const limit = AUTO_FIX_LIMITS[tier]

  const current = await db.query(
    `SELECT used FROM quota_usage
     WHERE repo_full_name = $1 AND month = $2`,
    [repoFullName, month]
  )

  const used = current.rows[0]?.used ?? 0

  if (used >= limit) {
    return {
      success: false,
      quota: await getAutoFixQuota(repoFullName, tier)
    }
  }

  await db.query(
    `INSERT INTO quota_usage (repo_full_name, month, used)
     VALUES ($1, $2, 1)
     ON CONFLICT (repo_full_name, month)
     DO UPDATE SET used = quota_usage.used + 1`,
    [repoFullName, month]
  )

  return {
    success: true,
    quota: await getAutoFixQuota(repoFullName, tier)
  }
}

export const resetAutoFixQuota = async (repoFullName: string): Promise<void> => {
  const month = getCurrentMonth()
  await db.query(
    `DELETE FROM quota_usage WHERE repo_full_name = $1 AND month = $2`,
    [repoFullName, month]
  )
}

export const getUpgradeMessage = (tier: PlanTier): string => {
  const nextTier = tier === 'free' ? 'base' : tier === 'base' ? 'pro' : null
  const nextLimit = nextTier ? AUTO_FIX_LIMITS[nextTier as PlanTier] : null

  let message = `## ⚡ Auto Fix Limit Reached\n\nYou've used all automated fix requests available in your current plan (${tier}).`

  if (nextTier && nextLimit) {
    message += `\n\nUpgrade to **${nextTier}** (${nextLimit} fixes/month) to continue using PRIX AI automated fixes.`
  }

  return message
}