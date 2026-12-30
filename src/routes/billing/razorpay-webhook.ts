import {resolveOwner} from '../../billing/checkout'
import {isValidUpgradeTag} from '../../billing/constants'
import {verifyRazorpayWebhookSignature} from '../../billing/security'
import {
  recordRevenueEventInTx,
  settlePayment,
  withWebhookIdempotency
} from '../../billing/ledger'
import {schedulePostUpgradeRenewal} from '../../billing/renewal-switch'
import type {PaidPlanTier, Region} from '../../billing/constants'

export function registerRazorpayWebhookRoute(router: any, logger: {error: (msg: string) => void}): void {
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
      let postUpgradeTask: {
        githubId: number
        subId: string
        plan: PaidPlanTier
        region: Region
      } | null = null
      const {duplicate} = await withWebhookIdempotency(eventId, 'razorpay', async client => {
        if (eventType === 'payment.captured') {
          if (!payEntity?.order_id || !paymentId) return
          const order = await client.query(
            "SELECT github_id, plan, region, parent_subscription FROM billing_checkouts WHERE provider='razorpay' AND kind='upgrade' AND external_id=$1",
            [payEntity.order_id]
          )
          if (!order.rowCount) {
            if (isValidUpgradeTag(payEntity?.notes?.upgrade)) throw new Error('Unmatched upgrade')
            return // unrelated captures and subscription charges have separate events
          }
          const upgradeRow = order.rows[0]
          await settlePayment(
            client,
            'razorpay',
            Number(upgradeRow.github_id),
            payEntity.order_id,
            paymentId,
            payEntity.amount,
            payEntity.currency,
            undefined,
            true
          )
          if (upgradeRow.parent_subscription && upgradeRow.plan) {
            postUpgradeTask = {
              githubId: Number(upgradeRow.github_id),
              subId: String(upgradeRow.parent_subscription),
              plan: upgradeRow.plan as PaidPlanTier,
              region: upgradeRow.region as Region
            }
          }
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
      if (postUpgradeTask) {
        const task = postUpgradeTask as {githubId: number; subId: string; plan: PaidPlanTier; region: Region}
        await schedulePostUpgradeRenewal(task.githubId, 'razorpay', task.subId, task.plan, task.region).catch(() => {})
      }
      return res.json({received: true, ...(duplicate ? {duplicate: true} : {})})
    } catch (err: any) {
      logger.error(`Razorpay Webhook Error: ${err.message}`)
      return res.status(500).json({error: 'Webhook processing failed'})
    }
  })
}
