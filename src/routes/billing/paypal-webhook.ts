import {minor, resolveOwner} from '../../billing/checkout'
import {paypalFetch} from '../../billing/paypal'
import {
  recordRevenueEventInTx,
  settlePayment,
  withWebhookIdempotency
} from '../../billing/ledger'
import {schedulePostUpgradeRenewal} from '../../billing/renewal-switch'
import type {PaidPlanTier, Region} from '../../billing/constants'
import {parseJsonSafe, shortError} from './helpers'

export function registerPayPalWebhookRoute(router: any, logger: {error: (msg: string) => void}): void {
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
          'BILLING.SUBSCRIPTION.UPDATED',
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
      let postUpgradeTask: {
        githubId: number
        subId: string
        plan: PaidPlanTier
        region: Region
      } | null = null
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
          const qRes = await client.query(
            "SELECT plan, region, parent_subscription FROM billing_checkouts WHERE provider='paypal' AND kind='upgrade' AND external_id=$1 AND github_id=$2",
            [orderId, owner]
          )
          const upgradeRow = qRes.rows[0]
          if (upgradeRow?.parent_subscription && upgradeRow?.plan) {
            postUpgradeTask = {
              githubId: owner,
              subId: String(upgradeRow.parent_subscription),
              plan: upgradeRow.plan as PaidPlanTier,
              region: upgradeRow.region as Region
            }
          }
          return
        }
        const custom = parseJsonSafe(resource.custom_id || resource.custom)
        const githubId = await resolveOwner(client, 'paypal', subId, resource.sale_id || saleId)

        if (eventType === 'BILLING.SUBSCRIPTION.UPDATED') {
          if (subId && resource?.plan_id) {
            await client.query(
              `UPDATE users u
               SET renewal_switch_status = 'scheduled',
                   renewal_approval_url = NULL,
                   renewal_switch_error = NULL,
                   updated_at = NOW()
               FROM billing_checkouts b
               JOIN paypal_plans p ON p.internal_plan_id = concat_ws('_', b.provider, b.scheduled_plan, b.region, b.currency, b.scheduled_amount)
               WHERE u.github_id = $1
                 AND u.subscription_provider = 'paypal'
                 AND u.subscription_id = $2
                 AND b.provider = 'paypal'
                 AND b.external_id = $2
                 AND b.kind = 'subscription'
                 AND b.scheduled_plan IS NOT NULL
                 AND p.paypal_plan_id = $3`,
              [githubId, subId, String(resource.plan_id)]
            )
          }
        } else if (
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
      if (postUpgradeTask) {
        const task = postUpgradeTask as {githubId: number; subId: string; plan: PaidPlanTier; region: Region}
        await schedulePostUpgradeRenewal(task.githubId, 'paypal', task.subId, task.plan, task.region).catch(() => {})
      }
      return res.json({received: true, ...(duplicate ? {duplicate: true} : {})})
    } catch (err: any) {
      logger.error(`PayPal Webhook Error: ${err.message}`)
      return res.status(500).json({error: 'Webhook processing failed'})
    }
  })
}
