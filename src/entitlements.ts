/**
 * Centralized Capabilities & Entitlements Module
 *
 * Preserves the exact audited plan baseline from eligibility.ts & billing/constants.ts.
 * Exposes sanitized capability descriptors to the frontend without leaking internal
 * AI spending budgets, USD caps, cost ratios, or model identifiers.
 */

import type {PlanTier} from './billing/constants'

export type FeatureKey =
  | 'ai_review'
  | 'ai_fix'
  | 'issue_plan'
  | 'merge_resolution'
  | 'test_generation'
  | 'ci_analysis'
  | 'ci_fix'
  | 'verification'
  | 'private_repos'
  | 'repo_index'
  | 'repo_audit'
  | 'repo_memory'
  | 'repo_chat'
  | 'auto_docs'
  | 'pr_walkthrough'
  | 'scheduled_audits'
  | 'cross_repo'
  | 'db_aware_reviews'
  | 'autonomous_heal'
  | 'issue_implement'
  | 'feature_completeness'
  | 'organizations'
  | 'team_standards'
  | 'team_analytics'

export interface PlanCapabilities {
  plan: PlanTier
  displayName: string
  publicRepos: boolean
  privateRepos: boolean
  maxSelectedRepos: number | null
  monthlyReviewsLimit: number | null
  dailyReviewsLimit: number | null
  monthlyFixesLimit: number | null
  monthlyPlansLimit: number | null
  combinedMonthlyLimit: number | null
  maxConcurrentJobs: number
  retentionDays: number
  features: Record<FeatureKey, boolean>
}

const ALL_TRUE_BASE: Record<FeatureKey, boolean> = {
  ai_review: true,
  ai_fix: true,
  issue_plan: true,
  merge_resolution: true,
  test_generation: true,
  ci_analysis: true,
  ci_fix: false,
  verification: false,
  private_repos: false,
  repo_index: true,
  repo_audit: false,
  repo_memory: false,
  repo_chat: true,
  auto_docs: true,
  pr_walkthrough: true,
  scheduled_audits: false,
  cross_repo: false,
  db_aware_reviews: false,
  autonomous_heal: false,
  issue_implement: false,
  feature_completeness: false,
  organizations: false,
  team_standards: false,
  team_analytics: false
}

export const PLAN_CAPABILITIES: Record<PlanTier, PlanCapabilities> = {
  free: {
    plan: 'free',
    displayName: 'Free',
    publicRepos: true,
    privateRepos: false,
    maxSelectedRepos: 5,
    monthlyReviewsLimit: 15,
    dailyReviewsLimit: 5,
    monthlyFixesLimit: 3,
    monthlyPlansLimit: 3,
    combinedMonthlyLimit: null,
    maxConcurrentJobs: 1,
    retentionDays: 14,
    features: {
      ...ALL_TRUE_BASE,
      repo_chat: true,
      auto_docs: true,
      pr_walkthrough: true
    }
  },
  starter: {
    plan: 'starter',
    displayName: 'Starter',
    publicRepos: true,
    privateRepos: false,
    maxSelectedRepos: null,
    monthlyReviewsLimit: null,
    dailyReviewsLimit: null,
    monthlyFixesLimit: null,
    monthlyPlansLimit: 50,
    combinedMonthlyLimit: 400,
    maxConcurrentJobs: 2,
    retentionDays: 30,
    features: {
      ...ALL_TRUE_BASE,
      repo_audit: true
    }
  },
  pro: {
    plan: 'pro',
    displayName: 'Pro',
    publicRepos: true,
    privateRepos: true,
    maxSelectedRepos: null,
    monthlyReviewsLimit: null,
    dailyReviewsLimit: null,
    monthlyFixesLimit: null,
    monthlyPlansLimit: null,
    combinedMonthlyLimit: 1000,
    maxConcurrentJobs: 3,
    retentionDays: 30,
    features: {
      ...ALL_TRUE_BASE,
      ci_fix: true,
      verification: true,
      private_repos: true,
      repo_audit: true,
      repo_memory: true,
      cross_repo: true,
      autonomous_heal: true,
      feature_completeness: true
    }
  },
  pro_plus: {
    plan: 'pro_plus',
    displayName: 'Pro+',
    publicRepos: true,
    privateRepos: true,
    maxSelectedRepos: null,
    monthlyReviewsLimit: null,
    dailyReviewsLimit: null,
    monthlyFixesLimit: null,
    monthlyPlansLimit: null,
    combinedMonthlyLimit: 1500,
    maxConcurrentJobs: 4,
    retentionDays: 60,
    features: {
      ...ALL_TRUE_BASE,
      ci_fix: true,
      verification: true,
      private_repos: true,
      repo_audit: true,
      repo_memory: true,
      scheduled_audits: true,
      cross_repo: true,
      db_aware_reviews: true,
      autonomous_heal: true,
      issue_implement: true,
      feature_completeness: true
    }
  },
  team: {
    plan: 'team',
    displayName: 'Team',
    publicRepos: true,
    privateRepos: true,
    maxSelectedRepos: null,
    monthlyReviewsLimit: null,
    dailyReviewsLimit: null,
    monthlyFixesLimit: null,
    monthlyPlansLimit: null,
    combinedMonthlyLimit: 3000,
    maxConcurrentJobs: 6,
    retentionDays: 90,
    features: {
      ...ALL_TRUE_BASE,
      ci_fix: true,
      verification: true,
      private_repos: true,
      repo_audit: true,
      repo_memory: true,
      scheduled_audits: true,
      cross_repo: true,
      db_aware_reviews: true,
      autonomous_heal: true,
      issue_implement: true,
      feature_completeness: true,
      organizations: true,
      team_standards: true,
      team_analytics: true
    }
  }
}

export function normalizePlan(plan: string | null | undefined): PlanTier {
  const key = String(plan || 'free').trim().toLowerCase()
  if (key === 'starter' || key === 'pro' || key === 'pro_plus' || key === 'team') return key
  return 'free'
}

export function getCapabilitiesForPlan(plan: string | null | undefined): PlanCapabilities {
  return PLAN_CAPABILITIES[normalizePlan(plan)]
}

export function hasFeature(plan: string | null | undefined, feature: FeatureKey): boolean {
  return getCapabilitiesForPlan(plan).features[feature] === true
}

export interface SanitizedUsageSummary {
  plan: PlanTier
  displayName: string
  reviewsMonthly: number
  reviewsDaily: number
  fixesMonthly: number
  plansMonthly: number
  combinedMonthly: number
  resetAt: string | null
  capabilities: PlanCapabilities
}

export function buildSanitizedUsage(account: any): SanitizedUsageSummary {
  const plan = normalizePlan(account?.plan)
  return {
    plan,
    displayName: PLAN_CAPABILITIES[plan].displayName,
    reviewsMonthly: Number(account?.prs_reviewed_monthly ?? 0),
    reviewsDaily: Number(account?.prs_reviewed_daily ?? 0),
    fixesMonthly: Number(account?.auto_prs_monthly ?? 0),
    plansMonthly: Number(account?.issues_planned_monthly ?? 0),
    combinedMonthly: Number(account?.monthly_grand_total ?? 0),
    resetAt: account?.last_reset_at ? new Date(account.last_reset_at).toISOString() : null,
    capabilities: PLAN_CAPABILITIES[plan]
  }
}
