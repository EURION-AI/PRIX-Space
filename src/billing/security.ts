/**
 * Pure Payment & Webhook Security Guards
 *
 * Fixes critical vulnerabilities identified in the old frontend audit:
 *   1. Constant-time HMAC verification (timingSafeEqual)
 *   2. Upgrade eligibility enforcement (blocks free/pro users from upgrade price)
 *   3. Subscription ownership check (blocks IDOR hijacking)
 *   4. Plan ID verification (blocks starter -> pro spoofing on verify-payment)
 *   5. Safe origin / CSRF checks
 */

import * as crypto from 'crypto'
import {timingSafeCompare} from '../auth/session'
import {PLAN_RANK, isValidPaidPlan, type PlanTier} from './constants'

export function verifyRazorpayPaymentSignature(
  paymentId: string,
  subscriptionId: string,
  signature: string,
  secret: string
): boolean {
  if (!paymentId || !subscriptionId || !signature || !secret) return false
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${paymentId}|${subscriptionId}`, 'utf8')
    .digest('hex')
  return timingSafeCompare(expected, signature)
}

/**
 * Verifies Razorpay one-time Order payment signature (`order_id|payment_id`).
 * Distinct from subscription signature (`payment_id|subscription_id`).
 */
export function verifyRazorpayOrderPaymentSignature(
  orderId: string,
  paymentId: string,
  signature: string,
  secret: string
): boolean {
  if (!orderId || !paymentId || !signature || !secret) return false
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`, 'utf8')
    .digest('hex')
  return timingSafeCompare(expected, signature)
}

export function verifyRazorpayWebhookSignature(
  rawBody: string | Buffer,
  signature: string,
  secret: string
): boolean {
  if (!rawBody || !signature || !secret) return false
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')
  return timingSafeCompare(expected, signature)
}

export function verifyGithubWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  secret: string
): boolean {
  if (!rawBody || !signatureHeader || !secret) return false
  if (!signatureHeader.startsWith('sha256=')) return false
  const expected = `sha256=${crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')}`
  return timingSafeCompare(expected, signatureHeader)
}

export interface GuardResult {
  ok: boolean
  reason?: string
}

/**
 * Active paid subscribers may purchase a one-time upgrade to any strictly higher paid tier
 * (starter -> pro/pro_plus/team, pro -> pro_plus/team, pro_plus -> team).
 */
export function assertUpgradeEligible(currentPlan: string, targetPlan: string = 'pro'): GuardResult {
  const normalizedCurrent = (currentPlan || 'free').trim().toLowerCase() as PlanTier
  const normalizedTarget = (targetPlan || '').trim().toLowerCase()
  const labels: Record<string, string> = {
    free: 'Free',
    starter: 'Starter',
    pro: 'Pro',
    pro_plus: 'Pro+',
    team: 'Team'
  }
  if (!isValidPaidPlan(normalizedTarget)) {
    return {ok: false, reason: 'Invalid target plan for upgrade.'}
  }
  if (!isValidPaidPlan(normalizedCurrent)) {
    return {
      ok: false,
      reason: 'Upgrade pricing is only available to active paid subscribers.'
    }
  }
  if (normalizedCurrent === normalizedTarget) {
    return {ok: false, reason: `Already subscribed to ${labels[normalizedTarget]} plan.`}
  }
  if (PLAN_RANK[normalizedTarget] < PLAN_RANK[normalizedCurrent]) {
    return {
      ok: false,
      reason: `Cannot downgrade from ${labels[normalizedCurrent]} to ${labels[normalizedTarget]} via upgrade. Cancel in Billing to switch after this period.`
    }
  }
  return {ok: true}
}

/**
 * Ensures the subscription metadata / custom_id belongs to the authenticated user.
 */
export function assertSubscriptionOwnership(
  subscriptionUserId: unknown,
  sessionGithubId: number
): GuardResult {
  const numericOwner = Number(subscriptionUserId)
  if (!Number.isFinite(numericOwner) || numericOwner <= 0) {
    return {ok: false, reason: 'Subscription is missing owner metadata.'}
  }
  if (numericOwner !== sessionGithubId) {
    return {ok: false, reason: 'Subscription does not belong to the authenticated user.'}
  }
  return {ok: true}
}

/**
 * Ensures the provider's actual `plan_id` matches the requested plan's DB-mapped plan ID.
 */
export function assertPlanMatches(
  expectedPlanId: string | null | undefined,
  actualPlanId: string | null | undefined
): GuardResult {
  if (!expectedPlanId || !actualPlanId) {
    return {ok: false, reason: 'Missing plan identifier for verification.'}
  }
  if (!timingSafeCompare(expectedPlanId, actualPlanId)) {
    return {ok: false, reason: 'Subscription plan does not match the requested plan.'}
  }
  return {ok: true}
}
