/**
 * Shared DB Transaction, Webhook Idempotency & Lifecycle Helpers
 *
 * Eliminates duplicated BEGIN / dup-check / INSERT / COMMIT / ROLLBACK
 * boilerplate across Razorpay and PayPal routes, and provides consistent
 * plan activation, renewal, expiry, and revenue ledgering.
 */

import {db} from '../supabase'
import {getEffectiveBudgetCapUsd} from '../budget'
import {
  getLimitForPlan,
  isValidUpgradePair,
  PLAN_LIMITS,
  type PaidPlanTier,
  type PlanTier
} from './constants'

export type RevenueEventType =
  | 'subscription_started'
  | 'subscription_renewed'
  | 'subscription_upgraded'
  | 'payment_failed'
  | 'refund_issued'
  | 'chargeback_received'

export interface RevenueEventInput {
  eventType: RevenueEventType
  amount: number
  currency: string
  githubId: number | null
  subscriptionTier: string | null
  provider: 'razorpay' | 'paypal' | 'reward'
  providerPaymentId?: string | null
  subscriptionId?: string | null
  metadata?: Record<string, any>
}

export async function withTransaction<T>(fn: (client: any) => Promise<T>): Promise<T> {
  const client = await db.getPool().connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export async function withWebhookIdempotency(
  eventId: string,
  provider: 'razorpay' | 'paypal',
  fn: (client: any) => Promise<void>
): Promise<{duplicate: boolean}> {
  return withTransaction(async client => {
    // Atomic insert-or-skip using primary key / unique constraint on event_id
    const inserted = await client.query(
      `INSERT INTO processed_webhooks (event_id, provider)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, provider]
    )
    if (inserted.rowCount === 0) {
      return {duplicate: true}
    }
    await fn(client)
    return {duplicate: false}
  })
}

export async function recordRevenueEventInTx(client: any, input: RevenueEventInput): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO revenue_events
       (event_type, amount, currency, github_id, subscription_tier, provider, provider_payment_id, subscription_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (provider, provider_payment_id) WHERE provider_payment_id IS NOT NULL DO NOTHING`,
    [
      input.eventType,
      Math.round(Number(input.amount || 0)),
      String(input.currency || 'USD'),
      input.githubId,
      input.subscriptionTier,
      input.provider,
      input.providerPaymentId || null,
      input.subscriptionId || null,
      JSON.stringify(input.metadata || {})
    ]
  )
  return result.rowCount === 1
}

export async function settlePayment(
  c: any,
  provider: 'paypal' | 'razorpay',
  githubId: number,
  external: string,
  payment: string,
  amount: number,
  currency: string,
  periodEnd?: Date,
  upgrade = false
) {
  if (!payment || !external || !Number.isSafeInteger(amount) || amount <= 0)
    throw new Error('Missing payment')
  const user = (await c.query('SELECT * FROM users WHERE github_id=$1 FOR UPDATE', [githubId])).rows[0]
  const quote = (
    await c.query(
      'SELECT * FROM billing_checkouts WHERE provider=$1 AND external_id=$2 AND github_id=$3 FOR UPDATE',
      [provider, external, githubId]
    )
  ).rows[0]
  const initial = quote.status === 'pending'
  const matchesScheduled =
    !upgrade &&
    !initial &&
    Boolean(quote.scheduled_plan) &&
    Number.isSafeInteger(quote.scheduled_amount) &&
    quote.scheduled_amount === amount &&
    quote.currency === currency
  if (
    !user ||
    !quote ||
    quote.kind !== (upgrade ? 'upgrade' : 'subscription') ||
    (quote.amount !== amount && !matchesScheduled) ||
    quote.currency !== currency
  )
    throw new Error('Payment does not match checkout')
  const sub = upgrade ? quote.parent_subscription : external
  const plan = (matchesScheduled ? quote.scheduled_plan : quote.plan) as PaidPlanTier
  const revenueEventType = upgrade
    ? 'subscription_upgraded'
    : initial
      ? 'subscription_started'
      : 'subscription_renewed'
  if (
    !(await recordRevenueEventInTx(c, {
      eventType: revenueEventType,
      amount,
      currency,
      githubId,
      subscriptionTier: plan,
      provider,
      providerPaymentId: payment,
      subscriptionId: sub
    }))
  ) {
    const previous = await c.query(
      'SELECT 1 FROM revenue_events WHERE provider=$1 AND provider_payment_id=$2 AND github_id=$3 AND subscription_id=$4',
      [provider, payment, githubId, sub]
    )
    if (!previous.rowCount) throw new Error('Payment owner mismatch')
    return false
  }
  if (
    quote.status === 'expired' ||
    ((!initial || upgrade) && (user.subscription_id !== sub || user.subscription_provider !== provider))
  )
    throw new Error('Inactive checkout')
  if (upgrade) {
    const expectedFromPlan: string | null = quote.from_plan || (plan === 'pro' ? 'starter' : null)
    if (
      new Date(quote.created_at) < new Date(user.plan_started_at) ||
      !initial ||
      !expectedFromPlan ||
      user.plan !== expectedFromPlan ||
      !isValidUpgradePair(user.plan, plan) ||
      (user.subscription_status && user.subscription_status !== 'active') ||
      !(new Date(user.plan_expires_at).getTime() > Date.now())
    )
      throw new Error('Upgrade period ended')
    await c.query(
      'UPDATE users SET plan=$1,usage_limit_cap=$2,ai_budget_cap_usd=$3,updated_at=now() WHERE github_id=$4',
      [plan, getLimitForPlan(plan), getEffectiveBudgetCapUsd(plan), githubId]
    )
  } else {
    if (!periodEnd || !Number.isFinite(periodEnd.getTime())) throw new Error('Missing payment period')
    if (
      initial &&
      user.subscription_id &&
      user.subscription_id !== sub &&
      ['paused', 'active', 'past_due'].includes(user.subscription_status)
    )
      throw new Error('Subscription changed')
    if (
      !initial &&
      ['expired', 'cancelled', 'halted', 'cancel_at_period_end'].includes(user.subscription_status)
    )
      throw new Error('Closed subscription')
    if (!initial && new Date(user.plan_expires_at).getTime() >= periodEnd.getTime()) return false
    if (periodEnd.getTime() <= Date.now()) throw new Error('Expired payment period')
    await c.query(
      `UPDATE users SET plan=$1,subscription_id=$2,subscription_provider=$3,
      subscription_event_at=CASE WHEN subscription_id IS DISTINCT FROM $2 OR subscription_provider IS DISTINCT FROM $3 THEN NULL ELSE subscription_event_at END,
      subscription_status=CASE WHEN subscription_id=$2 AND subscription_provider=$3 AND subscription_status='paused' THEN 'paused' ELSE 'active' END,
      cancel_at_period_end=false,paused_at=CASE WHEN subscription_id=$2 AND subscription_provider=$3 AND subscription_status='paused' THEN paused_at END,last_payment_error=null,
      renewal_switch_status=NULL,renewal_switch_plan=NULL,renewal_switch_error=NULL,renewal_approval_url=NULL,
      plan_started_at=now(),plan_expires_at=$4,billing_day=extract(day from $4::timestamptz at time zone 'UTC'),
      usage_limit_cap=$5,ai_budget_cap_usd=$6,updated_at=now() WHERE github_id=$7`,
      [plan, sub, provider, periodEnd, getLimitForPlan(plan), getEffectiveBudgetCapUsd(plan), githubId]
    )
    if (matchesScheduled) {
      await c.query(
        'UPDATE billing_checkouts SET plan=$2,amount=$3,scheduled_plan=NULL,scheduled_amount=NULL WHERE id=$1',
        [quote.id, plan, amount]
      )
    }
  }
  await c.query("UPDATE billing_checkouts SET status='paid' WHERE id=$1", [quote.id])
  if (revenueEventType === 'subscription_started') {
    const refRes = await c.query(
      `UPDATE referrals
       SET has_purchased = TRUE, purchased_plan = $1, purchased_amount = $2
       WHERE referred_github_id = $3 AND has_purchased = FALSE
       RETURNING affiliate_id`,
      [plan, amount, githubId]
    )
    if (refRes.rowCount && refRes.rows[0]?.affiliate_id) {
      await c.query(
        'UPDATE affiliate_users SET paid_referral_count = paid_referral_count + 1 WHERE id = $1',
        [refRes.rows[0].affiliate_id]
      )
    }
  }
  return true
}

/**
 * Shared expiry handler used by BOTH `GET /api/auth/user` AND `verifyEligibility()`.
 * Promotes `queued_plan` if set (e.g., affiliate reward), otherwise downgrades to `free`
 * and marks `subscription_status = 'expired'`.
 */
export async function applyPlanExpiry(
  githubId: number,
  queuedPlan: string | null | undefined,
  executor: {query: (text: string, params?: any[]) => Promise<any>} = db
): Promise<any> {
  if (queuedPlan) {
    const nextPlan = queuedPlan as PlanTier
    const cap = PLAN_LIMITS[nextPlan] ?? PLAN_LIMITS.free
    const budgetCap = getEffectiveBudgetCapUsd(nextPlan)
    const promoted = await executor.query(
      `UPDATE users
       SET plan = $1,
           queued_plan = NULL,
           subscription_status = 'active',
           cancel_at_period_end = FALSE,
           paused_at = NULL,
           renewal_switch_status = NULL,
           renewal_switch_plan = NULL,
           renewal_switch_error = NULL,
           renewal_approval_url = NULL,
           plan_started_at = NOW(),
           plan_expires_at = NOW() + INTERVAL '1 month',
           usage_limit_cap = $2,
           ai_budget_cap_usd = $3,
           updated_at = NOW()
       WHERE github_id = $4 AND plan_expires_at<=now() AND queued_plan=$1
       RETURNING *`,
      [nextPlan, cap, budgetCap, githubId]
    )
    return promoted.rows[0]
  }

  const downgraded = await executor.query(
    `UPDATE users
     SET plan = 'free',
        subscription_id = CASE WHEN subscription_status IN ('paused','active','past_due') THEN subscription_id END,
        subscription_provider = CASE WHEN subscription_status IN ('paused','active','past_due') THEN subscription_provider END,
        subscription_status = CASE WHEN subscription_status IN ('paused','active','past_due') THEN subscription_status ELSE 'expired' END,
        cancel_at_period_end = FALSE,
        renewal_switch_status = NULL,
        renewal_switch_plan = NULL,
        renewal_switch_error = NULL,
        renewal_approval_url = NULL,
         usage_limit_cap = $1,
         ai_budget_cap_usd = 0,
         updated_at = NOW()
     WHERE github_id = $2 AND plan_expires_at<=now() AND plan<>'free'
     RETURNING *`,
    [PLAN_LIMITS.free, githubId]
  )
  return downgraded.rows[0]
}
