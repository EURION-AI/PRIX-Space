/**
 * PRIX Hardened Billing Routes (Razorpay + PayPal + One-Time Upgrades)
 *
 * Modularized across:
 *   - `src/billing/razorpay.ts`  (REST client + plan cache + timeout)
 *   - `src/billing/paypal.ts`    (REST client + single-flight token cache + plan cache)
 *   - `src/billing/ledger.ts`    (transactions + atomic webhook idempotency + plan activation)
 *   - `src/billing/security.ts`  (constant-time HMAC + ownership/plan/upgrade guards)
 *
 * Lifecycle spec: `docs/billing-cases.md`
 * Webhook config: `docs/billing-config.md`
 */

import {db} from '../supabase'
import {getSessionFromRequest} from '../auth/session'
import {bindCheckout, minor, reserveCheckout, resolveOwner} from '../billing/checkout'
import {
  PRICING,
  UPGRADE_PRICE_CENTS,
  isValidPaidPlan,
  isValidRegion,
  validateRedirectUrl,
  type PaidPlanTier,
  type Region
} from '../billing/constants'
import {
  assertPlanMatches,
  assertSubscriptionOwnership,
  assertUpgradeEligible,
  verifyRazorpayOrderPaymentSignature,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature
} from '../billing/security'
import {getOrCreateRazorpayPlan, razorpayFetch} from '../billing/razorpay'
import {getOrCreatePayPalPlan, paypalFetch} from '../billing/paypal'
import {
  settlePayment,
  recordRevenueEventInTx,
  withTransaction,
  withWebhookIdempotency
} from '../billing/ledger'

function getAppUrl(): string {
  return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(
    /\/$/,
    ''
  )
}

function parseJsonSafe(raw: unknown): Record<string, any> {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function shortError(val: unknown, fallback = 'payment_failed'): string {
  const s = String(val || fallback).trim()
  return s.length > 180 ? s.slice(0, 180) : s
}

// Reuse a provider object on retries, including after a lost HTTP response.
// A local timer cannot safely expire a subscription that is still payable remotely.
async function resumeCheckout(
  res: any,
  id: number,
  provider: string,
  region: Region,
  plan: PaidPlanTier,
  upgrade = false
) {
  const result = await db.query(
    `SELECT * FROM billing_checkouts WHERE github_id=$1 AND status='pending' AND external_id IS NOT NULL`,
    [id]
  )
  const q = result?.rows[0]
  const blocked = () =>
    res.status(409).json({error: 'Manage the current subscription or pending payment before retrying.'})
  if (!q) return blocked()
  const order = q.kind === 'upgrade'
  const key = encodeURIComponent(q.external_id)
  let remote: any
  if (q.provider === 'paypal') {
    const r = await paypalFetch(
      (order ? '/v2/checkout/orders/' : '/v1/billing/subscriptions/') + key,
      'GET'
    )
    if (!r.ok) return blocked()
    remote = r.data
  } else remote = await razorpayFetch((order ? '/orders/' : '/subscriptions/') + key, 'GET')
  const status = String(remote?.status || '').toLowerCase()
  if (['expired', 'voided', 'cancelled'].includes(status)) {
    await db.query("UPDATE billing_checkouts SET status='expired' WHERE id=$1 AND status='pending'", [q.id])
    return res.status(409).json({error: 'Previous checkout expired. Retry checkout.'})
  }
  if (
    provider !== q.provider ||
    region !== q.region ||
    plan !== q.plan ||
    upgrade !== order ||
    q.currency !== PRICING[region][plan].currency ||
    q.amount !== (upgrade ? UPGRADE_PRICE_CENTS[region] : PRICING[region][plan].price)
  )
    return blocked()
  const identity = order ? {orderId: q.external_id} : {subscriptionId: q.external_id}
  if (provider === 'paypal') {
    const approvalUrl = remote.links?.find(
      (link: any) => link.rel === 'approve' || link.rel === 'payer-action'
    )?.href
    if (!approvalUrl) return blocked()
    return res.json({success: true, provider, ...identity, approvalUrl})
  }
  if (status !== 'created' && !(order && status === 'attempted')) return blocked()
  return res.json({
    success: true,
    provider,
    ...identity,
    plan,
    region,
    amount: q.amount,
    currency: q.currency,
    keyId: process.env.RAZORPAY_KEY_ID
  })
}

export function registerBillingRoutes(router: any, logger: {error: (msg: string) => void}): void {
  // ─── RAZORPAY CHECKOUT ─────────────────────────────────────
  router.post('/razorpay/checkout', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {plan, region} = req.body || {}
      if (!isValidPaidPlan(plan) || !isValidRegion(region)) {
        return res.status(400).json({error: 'Invalid plan or region'})
      }

      const quote = await reserveCheckout(session.githubId, 'razorpay', plan, region)
      if (!quote) return await resumeCheckout(res, session.githubId, 'razorpay', region, plan)

      const planId = await getOrCreateRazorpayPlan(plan, region)
      const subscription = await razorpayFetch('/subscriptions', 'POST', {
        plan_id: planId,
        total_count: 120,
        quantity: 1,
        customer_notify: 1,
        notes: {userId: String(session.githubId), plan, region}
      })
      await bindCheckout(quote, subscription.id)
      return res.json({
        success: true,
        subscriptionId: subscription.id,
        keyId: process.env.RAZORPAY_KEY_ID,
        plan,
        region
      })
    } catch (err: any) {
      logger.error(`Razorpay Checkout Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to initialize Razorpay checkout'})
    }
  })

  // ─── RAZORPAY VERIFY SUBSCRIPTION ──────────────────────────
  router.post('/razorpay/verify-payment', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {razorpay_payment_id, razorpay_subscription_id, razorpay_signature, plan, region} =
        req.body || {}
      if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
        return res.status(400).json({error: 'Missing payment verification fields'})
      }
      if (!isValidPaidPlan(plan) || !isValidRegion(region)) {
        return res.status(400).json({error: 'Invalid plan or region'})
      }
      const secret = process.env.RAZORPAY_KEY_SECRET || ''
      if (
        !verifyRazorpayPaymentSignature(
          razorpay_payment_id,
          razorpay_subscription_id,
          razorpay_signature,
          secret
        )
      ) {
        return res.status(400).json({error: 'Invalid payment signature'})
      }

      const sub = await razorpayFetch(
        `/subscriptions/${encodeURIComponent(razorpay_subscription_id)}`,
        'GET'
      )
      const ownerCheck = assertSubscriptionOwnership(sub?.notes?.userId, session.githubId)
      if (!ownerCheck.ok) return res.status(403).json({error: ownerCheck.reason})

      const planRow = await db.query(
        `SELECT p.razorpay_plan_id,b.amount,b.currency FROM razorpay_plans p
         JOIN billing_checkouts b ON p.internal_plan_id=concat_ws('_',b.provider,b.plan,b.region,b.currency,b.amount)
         WHERE b.provider='razorpay' AND b.external_id=$1 AND b.github_id=$2 AND b.plan=$3 AND b.region=$4`,
        [razorpay_subscription_id, session.githubId, plan, region]
      )
      const planCheck = assertPlanMatches(planRow.rows[0]?.razorpay_plan_id, sub?.plan_id)
      if (!planCheck.ok) return res.status(400).json({error: planCheck.reason})

      const payment = await razorpayFetch('/payments/' + encodeURIComponent(razorpay_payment_id), 'GET')
      if (payment.status !== 'captured') return res.status(409).json({error: 'Capture pending'})
      await withTransaction(c =>
        settlePayment(
          c,
          'razorpay',
          session.githubId,
          razorpay_subscription_id,
          razorpay_payment_id,
          payment.amount,
          payment.currency,
          new Date(Number(sub.current_end) * 1000)
        )
      )

      return res.json({success: true, plan})
    } catch (err: any) {
      logger.error(`Razorpay Verify Error: ${err.message}`)
      return res.status(500).json({error: 'Payment verification failed'})
    }
  })

  // ─── RAZORPAY VERIFY ONE-TIME UPGRADE ──────────────────────
  router.post('/razorpay/verify-upgrade', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {razorpay_order_id, razorpay_payment_id, razorpay_signature} = req.body || {}
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({error: 'Missing upgrade verification fields'})
      }
      const secret = process.env.RAZORPAY_KEY_SECRET || ''
      if (
        !verifyRazorpayOrderPaymentSignature(
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature,
          secret
        )
      ) {
        return res.status(400).json({error: 'Invalid upgrade signature'})
      }

      const order = await razorpayFetch(`/orders/${encodeURIComponent(razorpay_order_id)}`, 'GET')
      const ownerCheck = assertSubscriptionOwnership(order?.notes?.userId, session.githubId)
      if (!ownerCheck.ok) return res.status(403).json({error: ownerCheck.reason})
      if (order?.notes?.upgrade !== 'starter_to_pro') {
        return res.status(400).json({error: 'Order is not a valid Starter to Pro upgrade'})
      }

      if (order.status !== 'paid') return res.status(409).json({error: 'Capture pending'})
      await withTransaction(c =>
        settlePayment(
          c,
          'razorpay',
          session.githubId,
          razorpay_order_id,
          razorpay_payment_id,
          order.amount,
          order.currency,
          undefined,
          true
        )
      )

      return res.json({success: true, plan: 'pro'})
    } catch (err: any) {
      logger.error(`Razorpay Verify Upgrade Error: ${err.message}`)
      return res.status(500).json({error: 'Upgrade verification failed'})
    }
  })

  // ─── RAZORPAY PAUSE / RESUME / CANCEL ──────────────────────
  router.post('/razorpay/pause-subscription', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT subscription_id, subscription_provider, subscription_status FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const subId = userRes.rows[0]?.subscription_id
      if (!subId || userRes.rows[0]?.subscription_provider !== 'razorpay') {
        return res.status(400).json({error: 'No active Razorpay subscription found'})
      }
      if (!['active'].includes(userRes.rows[0].subscription_status))
        return res.status(409).json({error: 'Subscription state changed'})

      await razorpayFetch(`/subscriptions/${encodeURIComponent(subId)}/pause`, 'POST', {
        pause_at: 'now'
      })
      const changed = await db.query(
        `UPDATE users
         SET subscription_event_at=now(), subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2 AND subscription_provider='razorpay' AND subscription_status=$3`,
        [session.githubId, subId, userRes.rows[0].subscription_status]
      )
      if (!changed.rowCount) return res.status(409).json({error: 'Subscription changed. Refresh billing.'})
      return res.json({success: true, status: 'paused'})
    } catch (err: any) {
      logger.error(`Razorpay Pause Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to pause subscription'})
    }
  })

  router.post('/razorpay/resume-subscription', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT subscription_id, subscription_provider, subscription_status FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const subId = userRes.rows[0]?.subscription_id
      if (!subId || userRes.rows[0]?.subscription_provider !== 'razorpay') {
        return res.status(400).json({error: 'No paused Razorpay subscription found'})
      }
      if (!['paused'].includes(userRes.rows[0].subscription_status))
        return res.status(409).json({error: 'Subscription state changed'})

      await razorpayFetch(`/subscriptions/${encodeURIComponent(subId)}/resume`, 'POST', {
        resume_at: 'now'
      })
      const changed = await db.query(
        `UPDATE users
         SET subscription_event_at=now(), subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2 AND subscription_provider='razorpay' AND subscription_status=$3`,
        [session.githubId, subId, userRes.rows[0].subscription_status]
      )
      if (!changed.rowCount) return res.status(409).json({error: 'Subscription changed. Refresh billing.'})
      return res.json({success: true, status: 'active'})
    } catch (err: any) {
      logger.error(`Razorpay Resume Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to resume subscription'})
    }
  })

  router.post('/razorpay/cancel-subscription', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT subscription_id, subscription_provider, subscription_status FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const subId = userRes.rows[0]?.subscription_id
      if (!subId || userRes.rows[0]?.subscription_provider !== 'razorpay') {
        return res.status(400).json({error: 'No active Razorpay subscription found'})
      }
      if (!['active', 'paused', 'past_due'].includes(userRes.rows[0].subscription_status))
        return res.status(409).json({error: 'Subscription state changed'})

      await razorpayFetch(`/subscriptions/${encodeURIComponent(subId)}/cancel`, 'POST', {
        cancel_at_cycle_end: 1
      })
      // Keep subscription_id & provider intact so late webhooks match & support can trace it
      const changed = await db.query(
        `UPDATE users
         SET subscription_event_at=now(), subscription_status = 'cancel_at_period_end', cancel_at_period_end = TRUE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2 AND subscription_provider='razorpay' AND subscription_status=$3`,
        [session.githubId, subId, userRes.rows[0].subscription_status]
      )
      if (!changed.rowCount) return res.status(409).json({error: 'Subscription changed. Refresh billing.'})
      return res.json({success: true, status: 'cancel_at_period_end'})
    } catch (err: any) {
      logger.error(`Razorpay Cancel Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to cancel subscription'})
    }
  })

  // ─── RAZORPAY WEBHOOK ──────────────────────────────────────
  router.post('/razorpay/webhook', async (req: any, res: any) => {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET || ''
    const signature = req.headers?.['x-razorpay-signature'] || ''
    const rawBody = req.rawBody || JSON.stringify(req.body || {})
    if (!verifyRazorpayWebhookSignature(rawBody, signature, secret)) {
      return res.status(401).json({error: 'Invalid webhook signature'})
    }

    const event = req.body || {}
    const eventType = String(event.event || '')
    if (
      ![
        'payment.captured',
        'subscription.charged',
        'subscription.paused',
        'subscription.resumed',
        'subscription.pending',
        'subscription.halted',
        'subscription.cancelled',
        'subscription.completed',
        'payment.failed',
        'refund.processed',
        'payment.dispute.created'
      ].includes(eventType)
    )
      return res.json({received: true, ignored: true})
    const subEntity = event?.payload?.subscription?.entity
    const payEntity = event?.payload?.payment?.entity
    const refundEntity = event?.payload?.refund?.entity
    const disputeEntity = event?.payload?.dispute?.entity
    const subId: string | null = subEntity?.id || payEntity?.subscription_id || payEntity?.order_id || null
    const paymentId: string | null =
      payEntity?.id || refundEntity?.payment_id || disputeEntity?.payment_id || null
    const entityId = refundEntity?.id || disputeEntity?.id || paymentId || subId || ''
    if (!entityId) {
      return res.status(400).json({error: 'Missing event identity'})
    }

    try {
      // Unified idempotency key for `subscription.charged` matches `/razorpay/verify-payment`
      const eventId =
        eventType === 'subscription.charged' && paymentId
          ? `rzp_pay_${paymentId}`
          : eventType.startsWith('refund.') && refundEntity?.id
            ? `rzp_refund_${refundEntity.id}`
            : `rzp_${entityId}_${eventType}_${event.created_at || 0}`

      const razorTime = Number(event.created_at) > 0 ? new Date(Number(event.created_at) * 1000) : null
      const {duplicate} = await withWebhookIdempotency(eventId, 'razorpay', async client => {
        if (eventType === 'payment.captured') {
          if (!payEntity?.order_id || !paymentId) return
          const order = await client.query(
            "SELECT github_id FROM billing_checkouts WHERE provider='razorpay' AND kind='upgrade' AND external_id=$1",
            [payEntity.order_id]
          )
          if (!order.rowCount) {
            if (payEntity?.notes?.upgrade === 'starter_to_pro') throw new Error('Unmatched upgrade')
            return // unrelated captures and subscription charges have separate events
          }
          await settlePayment(
            client,
            'razorpay',
            Number(order.rows[0].github_id),
            payEntity.order_id,
            paymentId,
            payEntity.amount,
            payEntity.currency,
            undefined,
            true
          )
          return
        }
        const githubId = await resolveOwner(client, 'razorpay', subId, paymentId)

        if (eventType === 'subscription.charged') {
          if (!subId || !paymentId || payEntity?.status !== 'captured') throw new Error('Incomplete charge')
          await settlePayment(
            client,
            'razorpay',
            githubId,
            subId,
            paymentId,
            payEntity.amount,
            payEntity.currency,
            new Date(Number(subEntity.current_end) * 1000)
          )
        } else if (eventType === 'subscription.paused') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='razorpay' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at) AND NOT cancel_at_period_end AND subscription_status NOT IN ('cancelled','expired','halted')`,
            [githubId, subId, razorTime]
          )
        } else if (eventType === 'subscription.resumed') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE, updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='razorpay' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at) AND NOT cancel_at_period_end AND subscription_status NOT IN ('cancelled','expired','halted')`,
            [githubId, subId, razorTime]
          )
        } else if (eventType === 'subscription.pending') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'past_due', updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='razorpay' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at) AND NOT cancel_at_period_end AND subscription_status NOT IN ('cancelled','expired','halted')`,
            [githubId, subId, razorTime]
          )
        } else if (eventType === 'subscription.halted') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'halted', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='razorpay' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at)`,
            [githubId, subId, razorTime]
          )
        } else if (eventType === 'subscription.cancelled' || eventType === 'subscription.completed') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'cancelled', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='razorpay' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at)`,
            [githubId, subId, razorTime]
          )
        } else if (eventType === 'payment.failed') {
          const reason = 'payment_failed'
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($4::timestamptz,now()), subscription_status = CASE WHEN subscription_status IN ('active', 'pending') THEN 'past_due' ELSE subscription_status END,
                 last_payment_error = $2,
                 updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='razorpay' AND subscription_id = $3 AND (subscription_event_at IS NULL OR $4::timestamptz>=subscription_event_at) AND NOT cancel_at_period_end AND subscription_status NOT IN ('cancelled','expired','halted')`,
            [githubId, reason, subId, razorTime]
          )
          await recordRevenueEventInTx(client, {
            eventType: 'payment_failed',
            amount: 0,
            currency: String(payEntity?.currency || 'INR'),
            githubId,
            subscriptionTier: subEntity?.notes?.plan || null,
            provider: 'razorpay',
            providerPaymentId: paymentId ? `fail_${paymentId}` : null,
            subscriptionId: subId,
            metadata: {eventId, reason, attemptedAmount: Number(payEntity?.amount || 0)}
          })
        } else if (eventType === 'refund.processed') {
          const refundId = refundEntity?.id || entityId
          await recordRevenueEventInTx(client, {
            eventType: 'refund_issued',
            amount: Math.abs(Number(refundEntity?.amount || 0)),
            currency: String(refundEntity?.currency || payEntity?.currency || 'INR'),
            githubId,
            subscriptionTier: null,
            provider: 'razorpay',
            providerPaymentId: `refund_${refundId}`,
            subscriptionId: subId,
            metadata: {eventId, eventType, paymentId}
          })
        } else if (eventType === 'payment.dispute.created') {
          await client.query(
            `UPDATE users SET last_payment_error = 'dispute_opened', updated_at = NOW() WHERE github_id = $1`,
            [githubId]
          )
          await recordRevenueEventInTx(client, {
            eventType: 'chargeback_received',
            amount: Math.abs(Number(disputeEntity?.amount || 0)),
            currency: String(disputeEntity?.currency || 'INR'),
            githubId,
            subscriptionTier: null,
            provider: 'razorpay',
            providerPaymentId: `dispute_${disputeEntity?.id || entityId}`,
            subscriptionId: subId,
            metadata: {eventId, eventType, paymentId}
          })
        }
      })
      return res.json({received: true, ...(duplicate ? {duplicate: true} : {})})
    } catch (err: any) {
      logger.error(`Razorpay Webhook Error: ${err.message}`)
      return res.status(500).json({error: 'Webhook processing failed'})
    }
  })

  // ─── PAYPAL CHECKOUT ───────────────────────────────────────
  router.post('/paypal/checkout', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {plan, region, returnUrl, cancelUrl} = req.body || {}
      if (!isValidPaidPlan(plan) || !isValidRegion(region)) {
        return res.status(400).json({error: 'Invalid plan or region'})
      }

      const quote = await reserveCheckout(session.githubId, 'paypal', plan, region)
      if (!quote) return await resumeCheckout(res, session.githubId, 'paypal', region, plan)

      const appUrl = getAppUrl()
      const safeReturn = validateRedirectUrl(
        returnUrl,
        `${appUrl}/checkout/success?plan=${plan}&region=${region}`
      )
      const safeCancel = validateRedirectUrl(cancelUrl, `${appUrl}/checkout/cancel`)

      const planId = await getOrCreatePayPalPlan(plan, region)
      const {ok, data: subData} = await paypalFetch('/v1/billing/subscriptions', 'POST', {
        plan_id: planId,
        custom_id: JSON.stringify({userId: session.githubId, plan, region}),
        application_context: {
          brand_name: 'PRIX AI',
          user_action: 'SUBSCRIBE_NOW',
          return_url: safeReturn,
          cancel_url: safeCancel
        }
      })
      const approvalLink = (subData?.links || []).find((l: any) => l.rel === 'approve')?.href
      if (!ok || !subData?.id || !approvalLink) {
        return res.status(500).json({error: 'Failed to create PayPal subscription'})
      }
      await bindCheckout(quote, subData.id)
      return res.json({success: true, subscriptionId: subData.id, approvalUrl: approvalLink})
    } catch (err: any) {
      logger.error(`PayPal Checkout Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to initialize PayPal checkout'})
    }
  })

  // ─── PAYPAL VERIFY SUBSCRIPTION ────────────────────────────
  router.post('/paypal/verify-payment', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {subscription_id, plan, region} = req.body || {}
      if (!subscription_id || typeof subscription_id !== 'string') {
        return res.status(400).json({error: 'Missing subscription_id'})
      }
      if (!isValidPaidPlan(plan) || !isValidRegion(region)) {
        return res.status(400).json({error: 'Invalid plan or region'})
      }

      const {ok, data: sub} = await paypalFetch(
        `/v1/billing/subscriptions/${encodeURIComponent(subscription_id)}`,
        'GET'
      )
      if (!ok) return res.status(400).json({error: 'Failed to fetch PayPal subscription'})
      if (sub.status !== 'ACTIVE' && sub.status !== 'APPROVED') {
        return res.status(400).json({error: `Subscription is not active (${sub.status})`})
      }

      const customMeta = parseJsonSafe(sub.custom_id)
      const ownerCheck = assertSubscriptionOwnership(customMeta.userId, session.githubId)
      if (!ownerCheck.ok) return res.status(403).json({error: ownerCheck.reason})

      const effectiveRegion: Region = region === 'IN' ? 'US' : region
      const planRow = await db.query(
        `SELECT p.paypal_plan_id,b.amount,b.currency FROM paypal_plans p
         JOIN billing_checkouts b ON p.internal_plan_id=concat_ws('_',b.provider,b.plan,b.region,b.currency,b.amount)
         WHERE b.provider='paypal' AND b.external_id=$1 AND b.github_id=$2 AND b.plan=$3 AND b.region=$4`,
        [subscription_id, session.githubId, plan, effectiveRegion]
      )
      const planCheck = assertPlanMatches(planRow.rows[0]?.paypal_plan_id, sub.plan_id)
      if (!planCheck.ok) return res.status(400).json({error: planCheck.reason})

      // Approval is not payment. The signed sale webhook is the sole entitlement writer.
      const confirmed = await db.query(
        `SELECT 1 FROM users WHERE github_id=$1 AND subscription_id=$2
        AND subscription_provider='paypal' AND plan=$3 AND plan_expires_at>now()`,
        [session.githubId, subscription_id, plan]
      )
      if (!confirmed.rowCount) return res.status(202).json({success: false, pending: true})
      return res.json({success: true, plan})
    } catch (err: any) {
      logger.error(`PayPal Verify Error: ${err.message}`)
      return res.status(500).json({error: 'PayPal verification failed'})
    }
  })

  // ─── PAYPAL CAPTURE ONE-TIME UPGRADE ───────────────────────
  router.post('/paypal/capture-upgrade', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {orderId} = req.body || {}
      if (!orderId || typeof orderId !== 'string') {
        return res.status(400).json({error: 'Missing orderId'})
      }

      // Inspect order BEFORE capturing to verify owner & upgrade intent
      const {ok: getOk, data: order} = await paypalFetch(
        `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
        'GET'
      )
      if (!getOk) return res.status(400).json({error: 'PayPal upgrade order not found'})

      const unit = order?.purchase_units?.[0]
      const meta = parseJsonSafe(unit?.custom_id)
      const ownerCheck = assertSubscriptionOwnership(meta.userId, session.githubId)
      if (!ownerCheck.ok) return res.status(403).json({error: ownerCheck.reason})
      if (meta.upgrade !== 'starter_to_pro') {
        return res.status(400).json({error: 'Order is not a valid Starter to Pro upgrade'})
      }

      const bound = await db.query(
        `SELECT b.status FROM billing_checkouts b JOIN users u USING(github_id)
        WHERE b.github_id=$1 AND b.provider='paypal' AND b.external_id=$2 AND b.kind='upgrade'
        AND u.subscription_provider='paypal' AND b.parent_subscription=u.subscription_id AND b.amount=$3 AND b.currency=$4
        AND (b.status='paid' OR (b.status='pending' AND u.subscription_status='active' AND b.created_at>=u.plan_started_at AND u.plan='starter' AND u.plan_expires_at>now()))`,
        [
          session.githubId,
          orderId,
          minor(unit.amount.value, unit.amount.currency_code),
          unit.amount.currency_code
        ]
      )
      if (!bound.rowCount) return res.status(409).json({error: 'Invalid checkout'})
      let captureData = order
      if (order.status !== 'COMPLETED') {
        const cap = await paypalFetch(
          `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
          'POST',
          {}
        )
        if (!cap.ok || cap.data?.status !== 'COMPLETED') {
          return res.status(400).json({error: 'Failed to capture PayPal upgrade payment'})
        }
        captureData = cap.data
      }

      const capture = captureData?.purchase_units?.[0]?.payments?.captures?.[0]
      if (capture?.status !== 'COMPLETED' || !capture.id)
        return res.status(409).json({error: 'Capture pending'})
      const currency = capture.amount.currency_code
      await withTransaction(c =>
        settlePayment(
          c,
          'paypal',
          session.githubId,
          orderId,
          capture.id,
          minor(capture.amount.value, currency),
          currency,
          undefined,
          true
        )
      )

      return res.json({success: true, plan: 'pro'})
    } catch (err: any) {
      logger.error(`PayPal Capture Upgrade Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to complete PayPal upgrade'})
    }
  })

  // ─── PAYPAL SUSPEND / ACTIVATE / CANCEL ────────────────────
  router.post('/paypal/suspend-subscription', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT subscription_id, subscription_provider, subscription_status FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const subId = userRes.rows[0]?.subscription_id
      if (!subId || userRes.rows[0]?.subscription_provider !== 'paypal') {
        return res.status(400).json({error: 'No active PayPal subscription found'})
      }
      if (!['active'].includes(userRes.rows[0].subscription_status))
        return res.status(409).json({error: 'Subscription state changed'})

      const {ok, status} = await paypalFetch(
        `/v1/billing/subscriptions/${encodeURIComponent(subId)}/suspend`,
        'POST',
        {reason: 'User requested pause'}
      )
      if (!ok && status !== 204) {
        return res.status(500).json({error: 'Failed to suspend PayPal subscription'})
      }
      const changed = await db.query(
        `UPDATE users
         SET subscription_event_at=now(), subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2 AND subscription_provider='paypal' AND subscription_status=$3`,
        [session.githubId, subId, userRes.rows[0].subscription_status]
      )
      if (!changed.rowCount) return res.status(409).json({error: 'Subscription changed. Refresh billing.'})
      return res.json({success: true, status: 'paused'})
    } catch (err: any) {
      logger.error(`PayPal Suspend Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to pause subscription'})
    }
  })

  router.post('/paypal/activate-subscription', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT subscription_id, subscription_provider, subscription_status FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const subId = userRes.rows[0]?.subscription_id
      if (!subId || userRes.rows[0]?.subscription_provider !== 'paypal') {
        return res.status(400).json({error: 'No paused PayPal subscription found'})
      }
      if (!['paused'].includes(userRes.rows[0].subscription_status))
        return res.status(409).json({error: 'Subscription state changed'})

      const {ok, status} = await paypalFetch(
        `/v1/billing/subscriptions/${encodeURIComponent(subId)}/activate`,
        'POST',
        {reason: 'User requested resume'}
      )
      if (!ok && status !== 204) {
        return res.status(500).json({error: 'Failed to reactivate PayPal subscription'})
      }
      const changed = await db.query(
        `UPDATE users
         SET subscription_event_at=now(), subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2 AND subscription_provider='paypal' AND subscription_status=$3`,
        [session.githubId, subId, userRes.rows[0].subscription_status]
      )
      if (!changed.rowCount) return res.status(409).json({error: 'Subscription changed. Refresh billing.'})
      return res.json({success: true, status: 'active'})
    } catch (err: any) {
      logger.error(`PayPal Activate Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to resume subscription'})
    }
  })

  router.post('/paypal/cancel-subscription', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT subscription_id, subscription_provider, subscription_status FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const subId = userRes.rows[0]?.subscription_id
      if (!subId || userRes.rows[0]?.subscription_provider !== 'paypal') {
        return res.status(400).json({error: 'No active PayPal subscription found'})
      }
      if (!['active', 'paused', 'past_due'].includes(userRes.rows[0].subscription_status))
        return res.status(409).json({error: 'Subscription state changed'})

      const {ok, status} = await paypalFetch(
        `/v1/billing/subscriptions/${encodeURIComponent(subId)}/cancel`,
        'POST',
        {reason: 'User requested cancellation'}
      )
      if (!ok && status !== 204) {
        return res.status(500).json({error: 'Failed to cancel PayPal subscription'})
      }
      // Keep subscription_id & provider intact so late webhooks match & support can trace it
      const changed = await db.query(
        `UPDATE users
         SET subscription_event_at=now(), subscription_status = 'cancel_at_period_end', cancel_at_period_end = TRUE, updated_at = NOW()
         WHERE github_id = $1 AND subscription_id = $2 AND subscription_provider='paypal' AND subscription_status=$3`,
        [session.githubId, subId, userRes.rows[0].subscription_status]
      )
      if (!changed.rowCount) return res.status(409).json({error: 'Subscription changed. Refresh billing.'})
      return res.json({success: true, status: 'cancel_at_period_end'})
    } catch (err: any) {
      logger.error(`PayPal Cancel Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to cancel subscription'})
    }
  })

  // ─── PAYPAL WEBHOOK ────────────────────────────────────────
  router.post('/paypal/webhook', async (req: any, res: any) => {
    try {
      const webhookId = process.env.PAYPAL_WEBHOOK_ID
      if (!webhookId) return res.status(500).json({error: 'PayPal webhook not configured'})

      const {ok: verified, data: verifyData} = await paypalFetch(
        '/v1/notifications/verify-webhook-signature',
        'POST',
        {
          transmission_id: req.headers['paypal-transmission-id'],
          transmission_time: req.headers['paypal-transmission-time'],
          cert_url: req.headers['paypal-cert-url'],
          auth_algo: req.headers['paypal-auth-algo'],
          transmission_sig: req.headers['paypal-transmission-sig'],
          webhook_id: webhookId,
          webhook_event: req.body
        }
      )
      if (!verified || verifyData?.verification_status !== 'SUCCESS') {
        return res.status(401).json({error: 'Invalid PayPal webhook signature'})
      }

      const rawId = req.body?.id
      if (!rawId) return res.status(400).json({error: 'Missing event identity'})
      const eventType = String(req.body?.event_type || '')
      if (
        ![
          'BILLING.SUBSCRIPTION.ACTIVATED',
          'BILLING.SUBSCRIPTION.RE-ACTIVATED',
          'BILLING.SUBSCRIPTION.SUSPENDED',
          'BILLING.SUBSCRIPTION.CANCELLED',
          'BILLING.SUBSCRIPTION.EXPIRED',
          'BILLING.SUBSCRIPTION.PAYMENT.FAILED',
          'PAYMENT.SALE.DENIED',
          'PAYMENT.CAPTURE.COMPLETED',
          'PAYMENT.SALE.COMPLETED',
          'PAYMENT.SALE.REFUNDED',
          'PAYMENT.SALE.REVERSED'
        ].includes(eventType)
      )
        return res.json({received: true, ignored: true})
      const resource = req.body?.resource || {}
      const saleId: string | null = resource?.id || null
      const subId: string | null = resource?.billing_agreement_id || resource?.id || null
      const eventId = eventType === 'PAYMENT.SALE.COMPLETED' && saleId ? `pp_sale_${saleId}` : `pp_${rawId}`
      let periodEnd: Date | undefined
      if (eventType === 'PAYMENT.SALE.COMPLETED' && resource.billing_agreement_id) {
        const sub = await paypalFetch(
          '/v1/billing/subscriptions/' + encodeURIComponent(resource.billing_agreement_id),
          'GET'
        )
        if (!sub.ok) throw new Error('Subscription unavailable')
        periodEnd = new Date(sub.data?.billing_info?.next_billing_time)
      }
      const paypalTime = req.body.create_time ? new Date(req.body.create_time) : null
      const {duplicate} = await withWebhookIdempotency(eventId, 'paypal', async client => {
        if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
          const orderId = resource.supplementary_data?.related_ids?.order_id
          if (!orderId || !saleId || resource.status !== 'COMPLETED') throw new Error('Incomplete capture')
          const owner = await resolveOwner(client, 'paypal', orderId, saleId)
          const currency = resource.amount.currency_code
          await settlePayment(
            client,
            'paypal',
            owner,
            orderId,
            saleId,
            minor(resource.amount.value, currency),
            currency,
            undefined,
            true
          )
          return
        }
        const custom = parseJsonSafe(resource.custom_id || resource.custom)
        const githubId = await resolveOwner(client, 'paypal', subId, resource.sale_id || saleId)

        if (
          eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' ||
          eventType === 'BILLING.SUBSCRIPTION.RE-ACTIVATED'
        ) {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'active', paused_at = NULL, cancel_at_period_end = FALSE,
                 last_payment_error = NULL, updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='paypal' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at) AND NOT cancel_at_period_end AND subscription_status NOT IN ('cancelled','expired','halted')`,
            [githubId, subId, paypalTime]
          )
        } else if (eventType === 'PAYMENT.SALE.COMPLETED') {
          if (!resource.billing_agreement_id || !subId || !saleId) throw new Error('Missing sale identity')
          const currency = resource.amount.currency || resource.amount.currency_code
          await settlePayment(
            client,
            'paypal',
            githubId,
            subId,
            saleId,
            minor(resource.amount.total ?? resource.amount.value, currency),
            currency,
            periodEnd
          )
        } else if (eventType === 'BILLING.SUBSCRIPTION.SUSPENDED') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'paused', paused_at = NOW(), updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='paypal' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at) AND NOT cancel_at_period_end AND subscription_status NOT IN ('cancelled','expired','halted')`,
            [githubId, subId, paypalTime]
          )
        } else if (eventType === 'BILLING.SUBSCRIPTION.CANCELLED') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'cancelled', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='paypal' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at)`,
            [githubId, subId, paypalTime]
          )
        } else if (eventType === 'BILLING.SUBSCRIPTION.EXPIRED') {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($3::timestamptz,now()), subscription_status = 'expired', cancel_at_period_end = TRUE, updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='paypal' AND subscription_id = $2 AND (subscription_event_at IS NULL OR $3::timestamptz>=subscription_event_at)`,
            [githubId, subId, paypalTime]
          )
        } else if (
          eventType === 'BILLING.SUBSCRIPTION.PAYMENT.FAILED' ||
          eventType === 'PAYMENT.SALE.DENIED'
        ) {
          await client.query(
            `UPDATE users
             SET subscription_event_at=coalesce($4::timestamptz,now()), subscription_status = CASE WHEN subscription_status IN ('active', 'pending') THEN 'past_due' ELSE subscription_status END,
                 last_payment_error = $2,
                 updated_at = NOW()
             WHERE github_id = $1 AND subscription_provider='paypal' AND subscription_id = $3 AND (subscription_event_at IS NULL OR $4::timestamptz>=subscription_event_at) AND NOT cancel_at_period_end AND subscription_status NOT IN ('cancelled','expired','halted')`,
            [githubId, shortError(eventType), subId, paypalTime]
          )
          await recordRevenueEventInTx(client, {
            eventType: 'payment_failed',
            amount: 0,
            currency: String(resource?.amount?.currency || 'USD'),
            githubId,
            subscriptionTier: custom.plan || null,
            provider: 'paypal',
            providerPaymentId: saleId ? `fail_${saleId}` : null,
            subscriptionId: subId,
            metadata: {eventId, eventType}
          })
        } else if (eventType === 'PAYMENT.SALE.REFUNDED') {
          const amountCents = minor(
            resource.amount.total ?? resource.amount.value,
            resource.amount.currency || resource.amount.currency_code
          )
          await recordRevenueEventInTx(client, {
            eventType: 'refund_issued',
            amount: Math.abs(amountCents),
            currency: String(resource?.amount?.currency || 'USD'),
            githubId,
            subscriptionTier: null,
            provider: 'paypal',
            providerPaymentId: saleId ? `refund_${saleId}` : null,
            subscriptionId: subId,
            metadata: {eventId, eventType}
          })
        } else if (eventType === 'PAYMENT.SALE.REVERSED') {
          const amountCents = minor(
            resource.amount.total ?? resource.amount.value,
            resource.amount.currency || resource.amount.currency_code
          )
          await client.query(
            `UPDATE users SET last_payment_error = 'chargeback_received', updated_at = NOW() WHERE github_id = $1`,
            [githubId]
          )
          await recordRevenueEventInTx(client, {
            eventType: 'chargeback_received',
            amount: Math.abs(amountCents),
            currency: String(resource?.amount?.currency || 'USD'),
            githubId,
            subscriptionTier: null,
            provider: 'paypal',
            providerPaymentId: saleId ? `rev_${saleId}` : null,
            subscriptionId: subId,
            metadata: {eventId, eventType}
          })
        }
      })
      return res.json({received: true, ...(duplicate ? {duplicate: true} : {})})
    } catch (err: any) {
      logger.error(`PayPal Webhook Error: ${err.message}`)
      return res.status(500).json({error: 'Webhook processing failed'})
    }
  })

  // ─── STARTER -> PRO UPGRADE (One-time order for both providers) ──
  router.post('/subscription/upgrade', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {region} = req.body || {}
      if (!isValidRegion(region)) return res.status(400).json({error: 'Invalid region'})

      const userRes = await db.query(
        'SELECT plan, subscription_id, subscription_provider FROM users WHERE github_id = $1',
        [session.githubId]
      )
      if (userRes.rowCount === 0) return res.status(404).json({error: 'User not found'})

      const user = userRes.rows[0]
      const eligibility = assertUpgradeEligible(user.plan)
      if (!eligibility.ok) return res.status(403).json({error: eligibility.reason})

      const provider = user.subscription_provider
      if (!['paypal', 'razorpay'].includes(provider) || req.body.provider !== provider)
        return res.status(409).json({error: 'Use your current provider'})
      const quote = await reserveCheckout(session.githubId, provider, 'pro', region, true)
      if (!quote) return await resumeCheckout(res, session.githubId, provider, region, 'pro', true)

      if (provider === 'paypal') {
        const effectiveRegion: Region = region === 'IN' ? 'US' : region
        const orderCurrency = PRICING[effectiveRegion].pro.currency
        const orderAmount =
          orderCurrency === 'JPY'
            ? String(UPGRADE_PRICE_CENTS[effectiveRegion])
            : (UPGRADE_PRICE_CENTS[effectiveRegion] / 100).toFixed(2)
        const appUrl = getAppUrl()
        const {ok, data: orderData} = await paypalFetch('/v2/checkout/orders', 'POST', {
          intent: 'CAPTURE',
          purchase_units: [
            {
              custom_id: JSON.stringify({userId: session.githubId, upgrade: 'starter_to_pro'}),
              amount: {currency_code: orderCurrency, value: orderAmount},
              description: 'PRIX AI one-time upgrade: Starter to Pro'
            }
          ],
          application_context: {
            return_url: `${appUrl}/checkout/success?upgrade=true`,
            cancel_url: `${appUrl}/checkout/cancel`
          }
        })
        const approveUrl = (orderData?.links || []).find((l: any) => l.rel === 'approve')?.href
        if (!ok || !orderData?.id || !approveUrl) {
          return res.status(500).json({error: 'Failed to create PayPal upgrade order'})
        }
        await bindCheckout(quote, orderData.id)
        return res.json({success: true, provider: 'paypal', orderId: orderData.id, approvalUrl: approveUrl})
      }

      const amount = UPGRADE_PRICE_CENTS[region]
      const currency = PRICING[region].pro.currency
      const order = await razorpayFetch('/orders', 'POST', {
        amount,
        currency,
        notes: {
          userId: String(session.githubId),
          upgrade: 'starter_to_pro',
          targetPlan: 'pro'
        }
      })
      await bindCheckout(quote, order.id)
      return res.json({
        success: true,
        provider: 'razorpay',
        orderId: order.id,
        amount,
        currency,
        keyId: process.env.RAZORPAY_KEY_ID
      })
    } catch (err: any) {
      logger.error(`Subscription Upgrade Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to start upgrade'})
    }
  })
}
