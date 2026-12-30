/**
 * Next-Cycle Renewal Plan Switching (Razorpay & PayPal)
 *
 * Ensures that after a mid-cycle one-time difference upgrade (e.g., Pro -> Pro+ or Pro+ -> Team),
 * the NEXT billing cycle charges ONLY ONCE for the full upgraded plan total:
 *
 *   - Razorpay (Card / e-Mandate): PATCH /subscriptions/:id { plan_id, schedule_change_at: 'cycle_end' }
 *     -> Automatically bills the single full upgraded price on the next cycle.
 *   - Razorpay (UPI Autopay): Razorpay blocks API edits to fixed UPI mandates.
 *     -> Schedules cancel_at_cycle_end: 1 so the user is NEVER silently billed the old lower plan
 *        or double-charged, and marks `manual_required` so Billing prompts one-click re-authorization.
 *   - PayPal: POST /v1/billing/subscriptions/:id/revise { plan_id, application_context }
 *     -> If PayPal returns an approval link (typical for price increases), stores `approval_required`
 *        with the buyer approval URL; otherwise marks `scheduled`. On permanent rejection, schedules
 *        cancel at period end + `manual_required` so the user is never double-charged.
 *   - Transient errors (429 / 5xx / timeout): marks `pending_retry` without cancelling the active sub,
 *     letting the user retry from Billing safely.
 */

import {db} from '../supabase'
import {PRICING, isValidPaidPlan, isValidRegion, type PaidPlanTier, type Region} from './constants'
import {getOrCreateRazorpayPlan, razorpayFetch, RazorpayRequestError} from './razorpay'
import {getOrCreatePayPalPlan, paypalFetch} from './paypal'
import {withTransaction} from './ledger'

export type RenewalSwitchStatus = 'scheduled' | 'approval_required' | 'pending_retry' | 'manual_required'

export interface RenewalSwitchResult {
  status: RenewalSwitchStatus | 'skipped'
  plan: PaidPlanTier | null
  approvalUrl?: string | null
  error?: string | null
}

function getAppUrl(): string {
  return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(
    /\/$/,
    ''
  )
}

function isSafePayPalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:') return null
    const host = parsed.hostname.toLowerCase()
    if (host === 'paypal.com' || host.endsWith('.paypal.com')) {
      return parsed.toString()
    }
    return null
  } catch {
    return null
  }
}

function isPermanentRazorpayMandateError(err: unknown): boolean {
  if (!(err instanceof RazorpayRequestError)) return false
  if (err.status !== 400) return false
  return /upi|cannot be updated|payment mode|mandate|not supported|not allowed/i.test(err.message)
}

export async function schedulePostUpgradeRenewal(
  githubId: number,
  provider: 'razorpay' | 'paypal',
  subscriptionId: string,
  targetPlan: PaidPlanTier,
  region?: Region
): Promise<RenewalSwitchResult> {
  if (!subscriptionId || !isValidPaidPlan(targetPlan)) {
    return {status: 'skipped', plan: null}
  }

  try {
    // Load active user & bound subscription quote to stay strictly idempotent
    const infoRes = await db.query(
      `SELECT u.plan, u.subscription_id, u.subscription_provider, u.subscription_status,
              u.renewal_switch_status, u.renewal_switch_plan, u.renewal_approval_url,
              b.id AS sub_quote_id, b.plan AS base_plan, b.region AS base_region,
              b.amount AS base_amount, b.currency AS base_currency, b.scheduled_plan
       FROM public.users u
       LEFT JOIN public.billing_checkouts b
         ON b.provider = u.subscription_provider
        AND b.external_id = u.subscription_id
        AND b.kind = 'subscription'
        AND b.status = 'paid'
       WHERE u.github_id = $1`,
      [githubId]
    )
    const row = infoRes.rows[0]
    if (!row || row.subscription_id !== subscriptionId || row.subscription_provider !== provider) {
      return {status: 'skipped', plan: null}
    }
    if (
      row.renewal_switch_plan === targetPlan &&
      (row.renewal_switch_status === 'scheduled' ||
        row.renewal_switch_status === 'approval_required' ||
        row.renewal_switch_status === 'manual_required')
    ) {
      return {
        status: row.renewal_switch_status,
        plan: targetPlan,
        approvalUrl: row.renewal_approval_url || null
      }
    }
    // If original subscription already equals targetPlan, no renewal switch needed
    if (row.base_plan === targetPlan && !row.scheduled_plan) {
      await db.query(
        `UPDATE public.users
         SET renewal_switch_status = NULL, renewal_switch_plan = NULL,
             renewal_switch_error = NULL, renewal_approval_url = NULL, updated_at = NOW()
         WHERE github_id = $1`,
        [githubId]
      )
      return {status: 'skipped', plan: targetPlan}
    }

    const effectiveRegion: Region = isValidRegion(region)
      ? region
      : isValidRegion(row.base_region)
        ? row.base_region
        : provider === 'razorpay'
          ? 'IN'
          : 'US'

    const scheduledAmount = PRICING[effectiveRegion][targetPlan].price

    if (provider === 'razorpay') {
      try {
        const razorpayPlanId = await getOrCreateRazorpayPlan(targetPlan, effectiveRegion)
        await razorpayFetch(`/subscriptions/${encodeURIComponent(subscriptionId)}`, 'PATCH', {
          plan_id: razorpayPlanId,
          schedule_change_at: 'cycle_end'
        })
        await withTransaction(async client => {
          await client.query(
            `UPDATE public.users
             SET renewal_switch_status = 'scheduled',
                 renewal_switch_plan = $2,
                 renewal_switch_error = NULL,
                 renewal_approval_url = NULL,
                 updated_at = NOW()
             WHERE github_id = $1 AND subscription_id = $3 AND subscription_provider = 'razorpay'`,
            [githubId, targetPlan, subscriptionId]
          )
          if (row.sub_quote_id) {
            await client.query(
              `UPDATE public.billing_checkouts
               SET scheduled_plan = $2, scheduled_amount = $3
               WHERE id = $1 AND kind = 'subscription'`,
              [row.sub_quote_id, targetPlan, scheduledAmount]
            )
          }
        })
        return {status: 'scheduled', plan: targetPlan}
      } catch (err: any) {
        if (isPermanentRazorpayMandateError(err)) {
          // UPI Autopay or immutable mandate: prevent silent renewal on old lower plan!
          try {
            await razorpayFetch(`/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, 'POST', {
              cancel_at_cycle_end: 1
            })
          } catch {
            // Subscription may already be set to cancel at cycle end
          }
          await withTransaction(async client => {
            await client.query(
              `UPDATE public.users
               SET subscription_status = CASE WHEN subscription_status IN ('active','paused','past_due') THEN 'cancel_at_period_end' ELSE subscription_status END,
                   cancel_at_period_end = TRUE,
                   subscription_event_at = NOW(),
                   renewal_switch_status = 'manual_required',
                   renewal_switch_plan = $2,
                   renewal_switch_error = 'upi_mandate_fixed_amount',
                   renewal_approval_url = NULL,
                   updated_at = NOW()
               WHERE github_id = $1 AND subscription_id = $3 AND subscription_provider = 'razorpay'`,
              [githubId, targetPlan, subscriptionId]
            )
            if (row.sub_quote_id) {
              await client.query(
                `UPDATE public.billing_checkouts
                 SET scheduled_plan = NULL, scheduled_amount = NULL
                 WHERE id = $1 AND kind = 'subscription'`,
                [row.sub_quote_id]
              )
            }
          })
          return {status: 'manual_required', plan: targetPlan, error: 'upi_mandate_fixed_amount'}
        }

        await db.query(
          `UPDATE public.users
           SET renewal_switch_status = 'pending_retry',
               renewal_switch_plan = $2,
               renewal_switch_error = $3,
               updated_at = NOW()
           WHERE github_id = $1 AND subscription_id = $4 AND subscription_provider = 'razorpay'`,
          [githubId, targetPlan, String(err?.message || 'renewal_switch_failed').slice(0, 160), subscriptionId]
        )
        return {
          status: 'pending_retry',
          plan: targetPlan,
          error: String(err?.message || 'renewal_switch_failed').slice(0, 160)
        }
      }
    }

    // ─── PAYPAL ───────────────────────────────────────────────
    try {
      const paypalPlanId = await getOrCreatePayPalPlan(targetPlan, effectiveRegion)
      const appUrl = getAppUrl()
      const {ok, status, data} = await paypalFetch(
        `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/revise`,
        'POST',
        {
          plan_id: paypalPlanId,
          application_context: {
            brand_name: 'PRIX AI',
            user_action: 'CONTINUE',
            return_url: `${appUrl}/dashboard/settings/billing?renewal=approved`,
            cancel_url: `${appUrl}/dashboard/settings/billing?renewal=cancelled`
          }
        }
      )

      if (ok) {
        const approveHref = Array.isArray(data?.links)
          ? isSafePayPalUrl(data.links.find((l: any) => l?.rel === 'approve')?.href)
          : null
        const nextStatus: RenewalSwitchStatus = approveHref ? 'approval_required' : 'scheduled'
        await withTransaction(async client => {
          await client.query(
            `UPDATE public.users
             SET renewal_switch_status = $2,
                 renewal_switch_plan = $3,
                 renewal_switch_error = NULL,
                 renewal_approval_url = $4,
                 updated_at = NOW()
             WHERE github_id = $1 AND subscription_id = $5 AND subscription_provider = 'paypal'`,
            [githubId, nextStatus, targetPlan, approveHref, subscriptionId]
          )
          if (row.sub_quote_id) {
            await client.query(
              `UPDATE public.billing_checkouts
               SET scheduled_plan = $2, scheduled_amount = $3
               WHERE id = $1 AND kind = 'subscription'`,
              [row.sub_quote_id, targetPlan, scheduledAmount]
            )
          }
        })
        return {status: nextStatus, plan: targetPlan, approvalUrl: approveHref}
      }

      // Permanent PayPal rejection (400 / 422): prevent silent billing on old lower plan
      if (status === 400 || status === 422) {
        await paypalFetch(`/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, 'POST', {
          reason: `Upgraded to ${targetPlan}; re-authorize upgraded plan at next cycle`
        }).catch(() => {})
        await withTransaction(async client => {
          await client.query(
            `UPDATE public.users
             SET subscription_status = CASE WHEN subscription_status IN ('active','paused','past_due') THEN 'cancel_at_period_end' ELSE subscription_status END,
                 cancel_at_period_end = TRUE,
                 subscription_event_at = NOW(),
                 renewal_switch_status = 'manual_required',
                 renewal_switch_plan = $2,
                 renewal_switch_error = 'paypal_revise_unavailable',
                 renewal_approval_url = NULL,
                 updated_at = NOW()
             WHERE github_id = $1 AND subscription_id = $3 AND subscription_provider = 'paypal'`,
            [githubId, targetPlan, subscriptionId]
          )
          if (row.sub_quote_id) {
            await client.query(
              `UPDATE public.billing_checkouts
               SET scheduled_plan = NULL, scheduled_amount = NULL
               WHERE id = $1 AND kind = 'subscription'`,
              [row.sub_quote_id]
            )
          }
        })
        return {status: 'manual_required', plan: targetPlan, error: 'paypal_revise_unavailable'}
      }

      await db.query(
        `UPDATE public.users
         SET renewal_switch_status = 'pending_retry',
             renewal_switch_plan = $2,
             renewal_switch_error = $3,
             updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $4 AND subscription_provider = 'paypal'`,
        [githubId, targetPlan, `paypal_http_${status}`, subscriptionId]
      )
      return {status: 'pending_retry', plan: targetPlan, error: `paypal_http_${status}`}
    } catch (err: any) {
      await db.query(
        `UPDATE public.users
         SET renewal_switch_status = 'pending_retry',
             renewal_switch_plan = $2,
             renewal_switch_error = $3,
             updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $4 AND subscription_provider = 'paypal'`,
        [githubId, targetPlan, String(err?.message || 'paypal_revise_failed').slice(0, 160), subscriptionId]
      )
      return {
        status: 'pending_retry',
        plan: targetPlan,
        error: String(err?.message || 'paypal_revise_failed').slice(0, 160)
      }
    }
  } catch (outer: any) {
    return {status: 'pending_retry', plan: targetPlan, error: String(outer?.message || 'renewal_switch_error').slice(0, 160)}
  }
}
