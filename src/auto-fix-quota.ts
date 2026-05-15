/**
 * Auto-Fix Quota Management System
 *
 * Tracks auto-fix usage per repository and enforces plan-based limits.
 */

export type PlanTier = 'free' | 'base' | 'pro'

export interface AutoFixQuota {
  used: number
  limit: number
  remaining: number
  resetDate: string
}

export interface AutoFixUsageRecord {
  repoFullName: string
  month: string // YYYY-MM format
  used: number
}

// Plan limits
export const AUTO_FIX_LIMITS: Record<PlanTier, number> = {
  free: 5,
  base: 75,
  pro: 200
}

// In-memory storage for quota tracking (in production, this would be a database)
const quotaCache = new Map<string, AutoFixUsageRecord>()

/**
 * Get the current month in YYYY-MM format
 */
function getCurrentMonth(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

/**
 * Get or create usage record for a repository
 */
function getUsageRecord(repoFullName: string): AutoFixUsageRecord {
  const month = getCurrentMonth()
  const key = `${repoFullName}:${month}`

  if (!quotaCache.has(key)) {
    quotaCache.set(key, {
      repoFullName,
      month,
      used: 0
    })
  }

  return quotaCache.get(key)!
}

/**
 * Get quota information for a repository
 */
export const getAutoFixQuota = (
  repoFullName: string,
  tier: PlanTier = 'base'
): AutoFixQuota => {
  const record = getUsageRecord(repoFullName)
  const limit = AUTO_FIX_LIMITS[tier]
  const remaining = Math.max(0, limit - record.used)

  // Calculate reset date (first day of next month)
  const now = new Date()
  const resetDate = new Date(now.getFullYear(), now.getMonth() + 1, 1)

  return {
    used: record.used,
    limit,
    remaining,
    resetDate: resetDate.toISOString()
  }
}

/**
 * Check if a repository has remaining auto-fix quota
 */
export const hasAutoFixQuota = (
  repoFullName: string,
  tier: PlanTier = 'base'
): boolean => {
  const quota = getAutoFixQuota(repoFullName, tier)
  return quota.remaining > 0
}

/**
 * Increment auto-fix usage for a repository
 */
export const incrementAutoFixUsage = (
  repoFullName: string,
  tier: PlanTier = 'base'
): {success: boolean; quota: AutoFixQuota} => {
  const record = getUsageRecord(repoFullName)
  const limit = AUTO_FIX_LIMITS[tier]

  if (record.used >= limit) {
    return {
      success: false,
      quota: getAutoFixQuota(repoFullName, tier)
    }
  }

  record.used++
  return {
    success: true,
    quota: getAutoFixQuota(repoFullName, tier)
  }
}

/**
 * Reset quota (for testing or manual override)
 */
export const resetAutoFixQuota = (repoFullName: string): void => {
  const month = getCurrentMonth()
  const key = `${repoFullName}:${month}`
  quotaCache.delete(key)
}

/**
 * Get upgrade message when quota is exceeded
 */
export const getUpgradeMessage = (tier: PlanTier): string => {
  const nextTier = tier === 'free' ? 'base' : tier === 'base' ? 'pro' : null
  const nextLimit = nextTier ? AUTO_FIX_LIMITS[nextTier as PlanTier] : null

  let message = `## ⚡ Auto Fix Limit Reached\n\nYou've used all automated fix requests available in your current plan (${tier}).`

  if (nextTier && nextLimit) {
    message += `\n\nUpgrade to **${nextTier}** (${nextLimit} fixes/month) to continue using PRIX AI automated fixes.`
  }

  return message
}
