/**
 * Shared DB Transaction & Webhook Idempotency Helpers
 *
 * Eliminates duplicated BEGIN / dup-check / INSERT / COMMIT / ROLLBACK
 * boilerplate across Razorpay and PayPal routes.
 */

import {db} from '../supabase'
import {getEffectiveBudgetCapUsd} from '../budget'
import {getLimitForPlan, type PaidPlanTier} from './constants'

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

export async function activatePaidPlanInTx(
  client: any,
  githubId: number,
  plan: PaidPlanTier,
  subscriptionId: string,
  provider: 'razorpay' | 'paypal',
  amount: number,
  currency: string,
  eventId: string,
  revenueEventType: 'subscription_started' | 'subscription_upgraded' = 'subscription_started'
): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO processed_webhooks (event_id, provider)
     VALUES ($1, $2)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [eventId, provider]
  )
  if (inserted.rowCount === 0) {
    return false
  }

  await client.query(
    `UPDATE users
     SET plan = $1, subscription_id = $2, subscription_provider = $3,
         plan_started_at = NOW(), plan_expires_at = NOW() + INTERVAL '30 days',
         billing_day = EXTRACT(DAY FROM NOW()),
         usage_limit_cap = $4, ai_budget_cap_usd = $5,
         queued_plan = NULL, updated_at = NOW()
     WHERE github_id = $6`,
    [plan, subscriptionId, provider, getLimitForPlan(plan), getEffectiveBudgetCapUsd(plan), githubId]
  )
  await client.query(
    `INSERT INTO revenue_events (event_type, amount, currency, github_id, subscription_tier, metadata)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [revenueEventType, amount, currency, githubId, plan, JSON.stringify({provider, subscriptionId})]
  )

  if (revenueEventType === 'subscription_started') {
    const refRes = await client.query(
      `UPDATE referrals
       SET has_purchased = TRUE, purchased_plan = $1, purchased_amount = $2
       WHERE referred_github_id = $3 AND has_purchased = FALSE
       RETURNING affiliate_id`,
      [plan, amount, githubId]
    )
    if (refRes.rowCount && refRes.rows[0]?.affiliate_id) {
      await client.query(
        'UPDATE affiliate_users SET paid_referral_count = paid_referral_count + 1 WHERE id = $1',
        [refRes.rows[0].affiliate_id]
      )
    }
  }
  return true
}
