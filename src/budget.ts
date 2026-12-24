/**
 * PRIX Per-User Monthly USD Budget Caps (30% of plan price default)
 *
 * Implements graceful 3-stage degradation so no user can ever burn past
 * their cap or cause negative margin on OpenRouter:
 *   - 0–75% of cap  -> `full`      (Tier 1 specialists + Tier 2 agent tools + Global Judge)
 *   - 75–100%       -> `lite`      (Tier 1 + Judge; skips Tier 2 tool loops to cut ~50% spend)
 *   - >= 100% / free -> `free_only` (routes strictly to `:free` OpenRouter models; $0 cost)
 */

export type BudgetMode = 'full' | 'lite' | 'free_only'

export const DEFAULT_BUDGET_CAP_RATIO = 0.3

/** Base monthly plan prices in USD (override caps via users.usage_limit_cap). */
export const PLAN_PRICES_USD: Record<string, number> = {
  free: 0,
  starter: 2.99,
  base: 2.99,
  pro: 5.99,
  pro_plus: 8.99,
  team: 19.0
}

export interface BudgetEvaluation {
  plan: string
  capUsd: number
  spentUsd: number
  remainingUsd: number
  ratioUsed: number
  mode: BudgetMode
  enableAgentTools: boolean
  useFreeModel: boolean
  warning?: string
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100
}

export function getBudgetCapRatio(): number {
  const raw = parseFloat(process.env.PRIX_BUDGET_CAP_RATIO || '')
  if (Number.isFinite(raw) && raw > 0 && raw <= 1) {
    return raw
  }
  return DEFAULT_BUDGET_CAP_RATIO
}

/**
 * Compute effective monthly USD budget cap for a user.
 * Honors explicit positive `customCapUsd` (from users.usage_limit_cap),
 * otherwise defaults to 30% of the plan's base USD price.
 */
export function getEffectiveBudgetCapUsd(
  plan: string,
  customCapUsd?: number | null,
  ratio: number = getBudgetCapRatio()
): number {
  const normalizedPlan = (plan || 'free').trim().toLowerCase()
  if (normalizedPlan === 'free') {
    return 0
  }
  if (typeof customCapUsd === 'number' && Number.isFinite(customCapUsd) && customCapUsd > 0) {
    return roundUsd(customCapUsd)
  }
  const price = PLAN_PRICES_USD[normalizedPlan] ?? PLAN_PRICES_USD.starter
  return roundUsd(price * ratio)
}

/**
 * Evaluate current review execution mode based on plan, spent USD, and cap.
 */
export function evaluateBudgetMode(
  plan: string,
  spentUsd: number,
  customCapUsd?: number | null
): BudgetEvaluation {
  const normalizedPlan = (plan || 'free').trim().toLowerCase()
  const safeSpent = Math.max(0, Number.isFinite(spentUsd) ? spentUsd : 0)
  const capUsd = getEffectiveBudgetCapUsd(normalizedPlan, customCapUsd)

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
    }
  }

  const ratioUsed = safeSpent / capUsd
  const remainingUsd = Math.max(0, capUsd - safeSpent)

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
    }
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
    }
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
  }
}

// Lightweight in-memory monthly spend ledger (safe zero-migration fallback until
// a staging/prod DB column is added to user_consumption).
const monthlySpendLedger = new Map<string, number>()

function spendKey(githubId: number, date: Date = new Date()): string {
  const ym = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
  return `${githubId}:${ym}`
}

export function getUserSpentUsd(githubId: number, date?: Date): number {
  return monthlySpendLedger.get(spendKey(githubId, date)) ?? 0
}

export function recordUserSpend(
  githubId: number,
  costUsd: number,
  date?: Date
): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) {
    return getUserSpentUsd(githubId, date)
  }
  const key = spendKey(githubId, date)
  const next = (monthlySpendLedger.get(key) ?? 0) + costUsd
  monthlySpendLedger.set(key, next)
  return next
}

export function resetUserSpend(githubId: number, date?: Date): void {
  monthlySpendLedger.delete(spendKey(githubId, date))
}

export function clearAllSpendLedger(): void {
  monthlySpendLedger.clear()
}
