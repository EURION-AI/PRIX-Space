/** Retail prices use provider minor units. Monthly limits are enforced in eligibility.ts. */

import {DEFAULT_BUDGET_CAP_RATIO, PLAN_PRICES_USD} from '../budget'

export type PlanTier = 'free' | 'starter' | 'pro' | 'pro_plus' | 'team'
export type PaidPlanTier = 'starter' | 'pro' | 'pro_plus' | 'team'

export type SubscriptionStatus =
  | 'none'
  | 'pending'
  | 'active'
  | 'paused'
  | 'past_due'
  | 'cancel_at_period_end'
  | 'cancelled'
  | 'halted'
  | 'expired'

export const PLAN_RANK: Record<PlanTier, number> = {
  free: 0,
  starter: 1,
  pro: 2,
  pro_plus: 3,
  team: 4
}

/**
 * Returns whichever plan tier is higher (`free < starter < pro < pro_plus < team`).
 * Renewal settlement uses the bound recurring quote directly.
 */
export function getHigherPlan(a: string, b: string): PlanTier {
  const normA = (a || 'free').trim().toLowerCase() as PlanTier
  const normB = (b || 'free').trim().toLowerCase() as PlanTier
  const rankA = PLAN_RANK[normA] ?? 0
  const rankB = PLAN_RANK[normB] ?? 0
  return rankA >= rankB ? (PLAN_RANK[normA] !== undefined ? normA : 'free') : (PLAN_RANK[normB] !== undefined ? normB : 'free')
}

/**
 * Returns true if the user already has a live subscription that blocks starting
 * a duplicate checkout (prevents double-billing).
 */
export function isBlockingActiveSubscription(user: {
  subscription_id?: string | null
  subscription_status?: string | null
  plan_expires_at?: string | Date | null
}): boolean {
  if (!user.subscription_id) return false
  const status = String(user.subscription_status || 'none').toLowerCase()
    return ['active','pending','paused','past_due'].includes(status)
}

export const PLAN_LIMITS: Record<PlanTier, number> = {
  free: 15,
  starter: 450,
  pro: 1000,
  pro_plus: 1500,
  team: 3000
}

export const PLAN_BUDGET_CAPS_USD: Record<PlanTier, number> = {
  free: 0,
  starter: Math.round(PLAN_PRICES_USD.starter * DEFAULT_BUDGET_CAP_RATIO * 100) / 100, // 0.90
  pro: Math.round(PLAN_PRICES_USD.pro * DEFAULT_BUDGET_CAP_RATIO * 100) / 100,         // 1.80
  pro_plus: Math.round(PLAN_PRICES_USD.pro_plus * DEFAULT_BUDGET_CAP_RATIO * 100) / 100, // 2.70
  team: Math.round(PLAN_PRICES_USD.team * DEFAULT_BUDGET_CAP_RATIO * 100) / 100        // 5.70
}

export const FREE_MAX_REPOS = 5

export const PRICING = {
  IN: {
    starter: {price: 24900, currency: 'INR', symbol: '₹', display: '₹249'},
    pro: {price: 49900, currency: 'INR', symbol: '₹', display: '₹499'},
    pro_plus: {price: 74900, currency: 'INR', symbol: '₹', display: '₹749'},
    team: {price: 159900, currency: 'INR', symbol: '₹', display: '₹1,599'}
  },
  US: {
    starter: {price: 299, currency: 'USD', symbol: '$', display: '$2.99'},
    pro: {price: 599, currency: 'USD', symbol: '$', display: '$5.99'},
    pro_plus: {price: 899, currency: 'USD', symbol: '$', display: '$8.99'},
    team: {price: 1900, currency: 'USD', symbol: '$', display: '$19.00'}
  },
  GB: {
    starter: {price: 249, currency: 'GBP', symbol: '£', display: '£2.49'},
    pro: {price: 499, currency: 'GBP', symbol: '£', display: '£4.99'},
    pro_plus: {price: 699, currency: 'GBP', symbol: '£', display: '£6.99'},
    team: {price: 1499, currency: 'GBP', symbol: '£', display: '£14.99'}
  },
  EU: {
    starter: {price: 279, currency: 'EUR', symbol: '€', display: '€2.79'},
    pro: {price: 549, currency: 'EUR', symbol: '€', display: '€5.49'},
    pro_plus: {price: 829, currency: 'EUR', symbol: '€', display: '€8.29'},
    team: {price: 1749, currency: 'EUR', symbol: '€', display: '€17.49'}
  },
  CA: {
    starter: {price: 399, currency: 'CAD', symbol: 'CA$', display: 'CA$3.99'},
    pro: {price: 799, currency: 'CAD', symbol: 'CA$', display: 'CA$7.99'},
    pro_plus: {price: 1199, currency: 'CAD', symbol: 'CA$', display: 'CA$11.99'},
    team: {price: 2599, currency: 'CAD', symbol: 'CA$', display: 'CA$25.99'}
  },
  AU: {
    starter: {price: 449, currency: 'AUD', symbol: 'A$', display: 'A$4.49'},
    pro: {price: 899, currency: 'AUD', symbol: 'A$', display: 'A$8.99'},
    pro_plus: {price: 1349, currency: 'AUD', symbol: 'A$', display: 'A$13.49'},
    team: {price: 2899, currency: 'AUD', symbol: 'A$', display: 'A$28.99'}
  },
  SG: {
    starter: {price: 399, currency: 'SGD', symbol: 'S$', display: 'S$3.99'},
    pro: {price: 799, currency: 'SGD', symbol: 'S$', display: 'S$7.99'},
    pro_plus: {price: 1199, currency: 'SGD', symbol: 'S$', display: 'S$11.99'},
    team: {price: 2499, currency: 'SGD', symbol: 'S$', display: 'S$24.99'}
  },
  NZ: {
    starter: {price: 499, currency: 'NZD', symbol: 'NZ$', display: 'NZ$4.99'},
    pro: {price: 999, currency: 'NZD', symbol: 'NZ$', display: 'NZ$9.99'},
    pro_plus: {price: 1499, currency: 'NZD', symbol: 'NZ$', display: 'NZ$14.99'},
    team: {price: 3199, currency: 'NZD', symbol: 'NZ$', display: 'NZ$31.99'}
  },
  CH: {
    starter: {price: 269, currency: 'CHF', symbol: 'CHF ', display: 'CHF 2.69'},
    pro: {price: 529, currency: 'CHF', symbol: 'CHF ', display: 'CHF 5.29'},
    pro_plus: {price: 799, currency: 'CHF', symbol: 'CHF ', display: 'CHF 7.99'},
    team: {price: 1699, currency: 'CHF', symbol: 'CHF ', display: 'CHF 16.99'}
  },
  JP: {
    starter: {price: 450, currency: 'JPY', symbol: '¥', display: '¥450'},
    pro: {price: 900, currency: 'JPY', symbol: '¥', display: '¥900'},
    pro_plus: {price: 1350, currency: 'JPY', symbol: '¥', display: '¥1,350'},
    team: {price: 2900, currency: 'JPY', symbol: '¥', display: '¥2,900'}
  },
  SE: {
    starter: {price: 2900, currency: 'SEK', symbol: 'kr ', display: 'kr 29'},
    pro: {price: 5900, currency: 'SEK', symbol: 'kr ', display: 'kr 59'},
    pro_plus: {price: 8900, currency: 'SEK', symbol: 'kr ', display: 'kr 89'},
    team: {price: 19900, currency: 'SEK', symbol: 'kr ', display: 'kr 199'}
  },
  NO: {
    starter: {price: 2900, currency: 'NOK', symbol: 'kr ', display: 'kr 29'},
    pro: {price: 5900, currency: 'NOK', symbol: 'kr ', display: 'kr 59'},
    pro_plus: {price: 8900, currency: 'NOK', symbol: 'kr ', display: 'kr 89'},
    team: {price: 19900, currency: 'NOK', symbol: 'kr ', display: 'kr 199'}
  },
  DK: {
    starter: {price: 1900, currency: 'DKK', symbol: 'kr ', display: 'kr 19'},
    pro: {price: 3900, currency: 'DKK', symbol: 'kr ', display: 'kr 39'},
    pro_plus: {price: 5900, currency: 'DKK', symbol: 'kr ', display: 'kr 59'},
    team: {price: 12900, currency: 'DKK', symbol: 'kr ', display: 'kr 129'}
  },
  PL: {
    starter: {price: 1199, currency: 'PLN', symbol: 'zł', display: 'zł11.99'},
    pro: {price: 2399, currency: 'PLN', symbol: 'zł', display: 'zł23.99'},
    pro_plus: {price: 3599, currency: 'PLN', symbol: 'zł', display: 'zł35.99'},
    team: {price: 7599, currency: 'PLN', symbol: 'zł', display: 'zł75.99'}
  },
  HK: {
    starter: {price: 2300, currency: 'HKD', symbol: 'HK$', display: 'HK$23'},
    pro: {price: 4600, currency: 'HKD', symbol: 'HK$', display: 'HK$46'},
    pro_plus: {price: 6900, currency: 'HKD', symbol: 'HK$', display: 'HK$69'},
    team: {price: 14900, currency: 'HKD', symbol: 'HK$', display: 'HK$149'}
  },
  BR: {
    starter: {price: 1690, currency: 'BRL', symbol: 'R$', display: 'R$16.90'},
    pro: {price: 3390, currency: 'BRL', symbol: 'R$', display: 'R$33.90'},
    pro_plus: {price: 4990, currency: 'BRL', symbol: 'R$', display: 'R$49.90'},
    team: {price: 10990, currency: 'BRL', symbol: 'R$', display: 'R$109.90'}
  },
  MX: {
    starter: {price: 5900, currency: 'MXN', symbol: 'MX$', display: 'MX$59'},
    pro: {price: 11900, currency: 'MXN', symbol: 'MX$', display: 'MX$119'},
    pro_plus: {price: 17900, currency: 'MXN', symbol: 'MX$', display: 'MX$179'},
    team: {price: 37900, currency: 'MXN', symbol: 'MX$', display: 'MX$379'}
  },
  IL: {
    starter: {price: 1090, currency: 'ILS', symbol: '₪', display: '₪10.90'},
    pro: {price: 2190, currency: 'ILS', symbol: '₪', display: '₪21.90'},
    pro_plus: {price: 3290, currency: 'ILS', symbol: '₪', display: '₪32.90'},
    team: {price: 6990, currency: 'ILS', symbol: '₪', display: '₪69.90'}
  }
} as const

export type Region = keyof typeof PRICING

export function isZeroDecimalCurrency(currency: string): boolean {
  return currency === 'JPY'
}

/** Difference between Starter ($2.99) and Pro ($5.99) for discounted one-time upgrade */
export const UPGRADE_PRICE_CENTS: Record<Region, number> = {
  IN: 25000,
  US: 300,
  GB: 250,
  EU: 270,
  CA: 400,
  AU: 450,
  SG: 400,
  NZ: 500,
  CH: 260,
  JP: 450,
  SE: 3000,
  NO: 3000,
  DK: 2000,
  PL: 1200,
  HK: 2300,
  BR: 1700,
  MX: 6000,
  IL: 1100
}

export type UpgradeSourcePlan = 'starter' | 'pro' | 'pro_plus'

export interface UpgradePair {
  from: UpgradeSourcePlan
  to: PaidPlanTier
}

export const VALID_UPGRADE_PAIRS: readonly UpgradePair[] = [
  {from: 'starter', to: 'pro'},
  {from: 'starter', to: 'pro_plus'},
  {from: 'starter', to: 'team'},
  {from: 'pro', to: 'pro_plus'},
  {from: 'pro', to: 'team'},
  {from: 'pro_plus', to: 'team'}
]

export function isValidUpgradePair(from: unknown, to: unknown): boolean {
  if (!isValidPaidPlan(from) || !isValidPaidPlan(to)) return false
  return PLAN_RANK[to] > PLAN_RANK[from]
}

export function getUpgradeTag(from: PaidPlanTier, to: PaidPlanTier): string {
  return `${from}_to_${to}`
}

export function parseUpgradeTag(tag: unknown): UpgradePair | null {
  if (typeof tag !== 'string' || !tag) return null
  const match = VALID_UPGRADE_PAIRS.find(p => getUpgradeTag(p.from, p.to) === tag)
  return match || null
}

export function isValidUpgradeTag(tag: unknown): boolean {
  return parseUpgradeTag(tag) !== null
}

/**
 * Computes the exact minor-unit price difference for a one-time mid-cycle upgrade.
 * Returns null if the transition is not a strict upward paid-tier upgrade.
 */
export function getUpgradeAmountMinor(
  from: PaidPlanTier,
  to: PaidPlanTier,
  region: Region
): number | null {
  if (!isValidUpgradePair(from, to)) return null
  if (from === 'starter' && to === 'pro') {
    return UPGRADE_PRICE_CENTS[region]
  }
  const diff = PRICING[region][to].price - PRICING[region][from].price
  return Number.isSafeInteger(diff) && diff > 0 ? diff : null
}

export const AFFILIATE_TIERS = {
  free: {requiredReferrals: 0},
  starter: {requiredReferrals: 2},
  pro: {requiredReferrals: 3}
} as const

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://www.prixai.xyz',
  'https://prixai.xyz',
  ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:3000'])
]

export function getAllowedOrigins(): string[] {
  const extra = (process.env.PRIX_ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  const appUrl = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').trim()
  const origins = new Set<string>([...DEFAULT_ALLOWED_ORIGINS, ...extra])
  if (appUrl) {
    try {
      origins.add(new URL(appUrl).origin)
    } catch {
      // ignore malformed APP_URL
    }
  }
  return Array.from(origins).filter(o => process.env.NODE_ENV !== 'production' || o.startsWith('https://'))
}

export function getLimitForPlan(plan: string): number {
  const key = (plan || 'free').trim().toLowerCase() as PlanTier
  return PLAN_LIMITS[key] ?? PLAN_LIMITS.free
}

export function getBudgetCapForPlan(plan: string): number {
  const key = (plan || 'free').trim().toLowerCase() as PlanTier
  return PLAN_BUDGET_CAPS_USD[key] ?? 0
}

export function planKey(provider:'paypal'|'razorpay',plan:PaidPlanTier,region:Region) {
  const price=PRICING[region][plan]
  return [provider,plan,region,price.currency,price.price].join('_')
}

export function isValidRegion(region: unknown): region is Region {
  return typeof region === 'string' && Object.prototype.hasOwnProperty.call(PRICING, region)
}

export function isValidPaidPlan(plan: unknown): plan is PaidPlanTier {
  return plan === 'starter' || plan === 'pro' || plan === 'pro_plus' || plan === 'team'
}

/**
 * Validates that a redirect/return/cancel URL belongs to an allowlisted origin.
 * Prevents open-redirect attacks in PayPal/OAuth flows.
 */
export function validateRedirectUrl(
  candidate: unknown,
  fallbackUrl: string,
  allowedOrigins: string[] = getAllowedOrigins()
): string {
  if (typeof candidate !== 'string' || !candidate.trim()) {
    return fallbackUrl
  }
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return fallbackUrl
    }
    if (allowedOrigins.includes(parsed.origin)) {
      return parsed.toString()
    }
    return fallbackUrl
  } catch {
    return fallbackUrl
  }
}
