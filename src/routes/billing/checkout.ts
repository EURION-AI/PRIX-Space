import {db} from '../../supabase'
import {getSessionFromRequest} from '../../auth/session'
import {bindCheckout, minor, reserveCheckout} from '../../billing/checkout'
import {
  PRICING,
  getUpgradeAmountMinor,
  getUpgradeTag,
  isValidPaidPlan,
  isValidRegion,
  parseUpgradeTag,
  validateRedirectUrl,
  type PaidPlanTier,
  type Region
} from '../../billing/constants'
import {
  assertPlanMatches,
  assertSubscriptionOwnership,
  assertUpgradeEligible,
  verifyRazorpayOrderPaymentSignature,
  verifyRazorpayPaymentSignature
} from '../../billing/security'
import {getOrCreateRazorpayPlan, razorpayFetch, RazorpayRequestError} from '../../billing/razorpay'
import {getOrCreatePayPalPlan, paypalFetch} from '../../billing/paypal'
import {settlePayment, withTransaction} from '../../billing/ledger'
import {schedulePostUpgradeRenewal} from '../../billing/renewal-switch'
import {getAppUrl, parseJsonSafe, resumeCheckout} from './helpers'

export function registerCheckoutRoutes(router: any, logger: {error: (msg: string) => void}): void {
  // ─── RAZORPAY CHECKOUT ─────────────────────────────────────
  router.post('/razorpay/checkout', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    let quote: string | undefined
    let subscriptionRequested = false
    try {
      const {plan, region} = req.body || {}
      if (!isValidPaidPlan(plan) || !isValidRegion(region)) {
        return res.status(400).json({error: 'Invalid plan or region'})
      }

      quote = await reserveCheckout(session.githubId, 'razorpay', plan, region)
      if (!quote) return await resumeCheckout(res, session.githubId, 'razorpay', region, plan)

      const planId = await getOrCreateRazorpayPlan(plan, region)
      subscriptionRequested = true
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
      const rejected =
        err instanceof RazorpayRequestError &&
        [400, 401, 403, 429].includes(err.status)
      if (quote && (!subscriptionRequested || rejected)) {
        try {
          await db.query(
            "UPDATE billing_checkouts SET status='expired' WHERE id=$1 AND status='pending' AND external_id IS NULL",
            [quote]
          )
        } catch {
          logger.error('Could not release the failed Razorpay checkout reservation')
          return res.status(503).json({code: 'checkout_pending', error: 'A previous checkout is still pending.'})
        }
      }
      // A lost response or failed bind can leave a provider subscription behind.
      if (subscriptionRequested && !rejected)
        return res.status(503).json({code: 'checkout_pending', error: 'A previous checkout is still pending.'})
      return res.status(503).json({code: 'checkout_unavailable', error: 'Razorpay checkout is temporarily unavailable.'})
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
        logger.error('Razorpay verify-payment rejected (400): missing_fields')
        return res.status(400).json({error: 'Missing payment verification fields'})
      }
      if (!isValidPaidPlan(plan) || !isValidRegion(region)) {
        logger.error(`Razorpay verify-payment rejected (400): invalid_plan_or_region`)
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
        logger.error('Razorpay verify-payment rejected (400): invalid_signature')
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
      const parsedUpgrade = parseUpgradeTag(order?.notes?.upgrade)
      if (!parsedUpgrade) {
        return res.status(400).json({error: 'Order is not a valid plan upgrade'})
      }
      const quoteRow = await db.query(
        `SELECT plan, from_plan, region, parent_subscription FROM billing_checkouts
         WHERE provider='razorpay' AND external_id=$1 AND github_id=$2 AND kind='upgrade'`,
        [razorpay_order_id, session.githubId]
      )
      const quote = quoteRow.rows[0]
      if (!quote) {
        return res.status(404).json({error: 'Upgrade checkout not found'})
      }
      const expectedFrom = quote.from_plan || (quote.plan === 'pro' ? 'starter' : null)
      if (quote.plan !== parsedUpgrade.to || expectedFrom !== parsedUpgrade.from) {
        return res.status(400).json({error: 'Upgrade order does not match checkout'})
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

      const renewalSwitch = quote.parent_subscription
        ? await schedulePostUpgradeRenewal(
            session.githubId,
            'razorpay',
            quote.parent_subscription,
            quote.plan,
            quote.region
          )
        : null

      return res.json({success: true, plan: quote.plan, renewalSwitch})
    } catch (err: any) {
      logger.error(`Razorpay Verify Upgrade Error: ${err.message}`)
      return res.status(500).json({error: 'Upgrade verification failed'})
    }
  })

  // ─── PAYPAL CHECKOUT ───────────────────────────────────────
  router.post('/paypal/checkout', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    let quote: string | undefined
    let subscriptionRequested = false
    try {
      const {plan, region, returnUrl, cancelUrl} = req.body || {}
      if (!isValidPaidPlan(plan) || !isValidRegion(region)) {
        return res.status(400).json({error: 'Invalid plan or region'})
      }

      quote = await reserveCheckout(session.githubId, 'paypal', plan, region)
      if (!quote) return await resumeCheckout(res, session.githubId, 'paypal', region, plan)

      const appUrl = getAppUrl()
      const safeReturn = validateRedirectUrl(
        returnUrl,
        `${appUrl}/checkout/success?plan=${plan}&region=${region}`
      )
      const safeCancel = validateRedirectUrl(cancelUrl, `${appUrl}/checkout/cancel`)

      const planId = await getOrCreatePayPalPlan(plan, region)
      subscriptionRequested = true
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
        if (!ok && quote) {
          await db.query(
            "UPDATE billing_checkouts SET status='expired' WHERE id=$1 AND status='pending' AND external_id IS NULL",
            [quote]
          ).catch(() => {})
        }
        return res.status(500).json({error: 'Failed to create PayPal subscription'})
      }
      await bindCheckout(quote, subData.id)
      return res.json({success: true, subscriptionId: subData.id, approvalUrl: approvalLink})
    } catch (err: any) {
      logger.error(`PayPal Checkout Error: ${err.message}`)
      if (quote && !subscriptionRequested) {
        await db.query(
          "UPDATE billing_checkouts SET status='expired' WHERE id=$1 AND status='pending' AND external_id IS NULL",
          [quote]
        ).catch(() => {})
      }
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
      const parsedUpgrade = parseUpgradeTag(meta.upgrade)
      if (!parsedUpgrade) {
        return res.status(400).json({error: 'Order is not a valid plan upgrade'})
      }

      const bound = await db.query(
        `SELECT b.status, b.region, b.parent_subscription FROM billing_checkouts b JOIN users u USING(github_id)
        WHERE b.github_id=$1 AND b.provider='paypal' AND b.external_id=$2 AND b.kind='upgrade'
        AND b.plan=$5 AND COALESCE(b.from_plan, CASE WHEN b.plan='pro' THEN 'starter' END)=$6
        AND u.subscription_provider='paypal' AND b.parent_subscription=u.subscription_id AND b.amount=$3 AND b.currency=$4
        AND (b.status='paid' OR (b.status='pending' AND u.subscription_status='active' AND b.created_at>=u.plan_started_at AND u.plan=$6 AND u.plan_expires_at>now()))`,
        [
          session.githubId,
          orderId,
          minor(unit.amount.value, unit.amount.currency_code),
          unit.amount.currency_code,
          parsedUpgrade.to,
          parsedUpgrade.from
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

      const parentSub = bound.rows[0]?.parent_subscription
      const renewalSwitch = parentSub
        ? await schedulePostUpgradeRenewal(
            session.githubId,
            'paypal',
            parentSub,
            parsedUpgrade.to,
            bound.rows[0]?.region
          )
        : null

      return res.json({success: true, plan: parsedUpgrade.to, renewalSwitch})
    } catch (err: any) {
      logger.error(`PayPal Capture Upgrade Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to complete PayPal upgrade'})
    }
  })

  // ─── PAID TIER UPGRADE (One-time difference order for both providers) ──
  // Supports all upward transitions: starter->pro/pro_plus/team, pro->pro_plus/team, pro_plus->team
  router.post('/subscription/upgrade', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    let quote: string | undefined
    let providerOrderRequested = false
    let activeProvider: 'paypal' | 'razorpay' | null = null
    try {
      const {region, plan: rawPlan, targetPlan: rawTargetPlan} = req.body || {}
      if (!isValidRegion(region)) return res.status(400).json({error: 'Invalid region'})
      const targetPlan = rawTargetPlan ?? rawPlan ?? 'pro'
      if (!isValidPaidPlan(targetPlan)) {
        return res.status(400).json({error: 'Invalid target plan'})
      }

      const userRes = await db.query(
        'SELECT plan, subscription_id, subscription_provider, subscription_status, plan_expires_at FROM users WHERE github_id = $1',
        [session.githubId]
      )
      if (userRes.rowCount === 0) return res.status(404).json({error: 'User not found'})

      const user = userRes.rows[0]
      const eligibility = assertUpgradeEligible(user.plan, targetPlan)
      if (!eligibility.ok) {
        return res.status(403).json({code: 'upgrade_ineligible', error: eligibility.reason})
      }
      if (
        (user.subscription_status && user.subscription_status !== 'active') ||
        (user.plan_expires_at && !(new Date(user.plan_expires_at).getTime() > Date.now()))
      ) {
        return res.status(409).json({
          code: 'checkout_conflict',
          error: 'Your subscription must be active to upgrade. Check Billing.'
        })
      }

      const provider = user.subscription_provider
      if (!['paypal', 'razorpay'].includes(provider) || req.body.provider !== provider) {
        return res
          .status(409)
          .json({code: 'upgrade_provider_mismatch', error: 'Use your current payment provider to upgrade.'})
      }
      if (provider === 'paypal' && region === 'IN') {
        return res.status(403).json({
          code: 'paypal_region_unavailable',
          error: 'PayPal upgrades are unavailable in your region. Manage your current subscription in Billing.'
        })
      }
      activeProvider = provider
      const fromPlan = String(user.plan).trim().toLowerCase() as PaidPlanTier
      const upgradeAmount = getUpgradeAmountMinor(fromPlan, targetPlan, region)
      if (!upgradeAmount) {
        return res.status(403).json({code: 'upgrade_ineligible', error: 'Invalid upgrade tier transition.'})
      }

      quote = await reserveCheckout(session.githubId, provider, targetPlan, region, true, fromPlan)
      if (!quote) {
        return await resumeCheckout(res, session.githubId, provider, region, targetPlan, true, fromPlan)
      }

      const upgradeTag = getUpgradeTag(fromPlan, targetPlan)
      const labels: Record<PaidPlanTier, string> = {
        starter: 'Starter',
        pro: 'Pro',
        pro_plus: 'Pro+',
        team: 'Team'
      }

      if (provider === 'paypal') {
        const orderCurrency = PRICING[region][targetPlan].currency
        const orderAmount =
          orderCurrency === 'JPY' ? String(upgradeAmount) : (upgradeAmount / 100).toFixed(2)
        const appUrl = getAppUrl()
        providerOrderRequested = true
        const {ok, data: orderData} = await paypalFetch('/v2/checkout/orders', 'POST', {
          intent: 'CAPTURE',
          purchase_units: [
            {
              custom_id: JSON.stringify({
                userId: session.githubId,
                upgrade: upgradeTag,
                fromPlan,
                targetPlan
              }),
              amount: {currency_code: orderCurrency, value: orderAmount},
              description: `PRIX AI one-time upgrade: ${labels[fromPlan]} to ${labels[targetPlan]}`
            }
          ],
          application_context: {
            return_url: `${appUrl}/checkout/success?upgrade=true&plan=${targetPlan}`,
            cancel_url: `${appUrl}/checkout/cancel`
          }
        })
        const approveUrl = (orderData?.links || []).find((l: any) => l.rel === 'approve')?.href
        if (!ok || !orderData?.id || !approveUrl) {
          if (!ok && quote) {
            await db.query(
              "UPDATE billing_checkouts SET status='expired' WHERE id=$1 AND status='pending' AND external_id IS NULL",
              [quote]
            ).catch(() => {})
          }
          return res.status(503).json({code: 'upgrade_unavailable', error: 'Failed to create PayPal upgrade order'})
        }
        await bindCheckout(quote, orderData.id)
        return res.json({
          success: true,
          provider: 'paypal',
          orderId: orderData.id,
          fromPlan,
          plan: targetPlan,
          amount: upgradeAmount,
          currency: orderCurrency,
          approvalUrl: approveUrl
        })
      }

      const currency = PRICING[region][targetPlan].currency
      providerOrderRequested = true
      const order = await razorpayFetch('/orders', 'POST', {
        amount: upgradeAmount,
        currency,
        notes: {
          userId: String(session.githubId),
          upgrade: upgradeTag,
          fromPlan,
          targetPlan
        }
      })
      await bindCheckout(quote, order.id)
      return res.json({
        success: true,
        provider: 'razorpay',
        orderId: order.id,
        fromPlan,
        plan: targetPlan,
        amount: upgradeAmount,
        currency,
        keyId: process.env.RAZORPAY_KEY_ID
      })
    } catch (err: any) {
      logger.error(`Subscription Upgrade Error: ${err.message}`)
      const rejected =
        activeProvider === 'razorpay' &&
        err instanceof RazorpayRequestError &&
        [400, 401, 403, 429].includes(err.status)
      if (quote && (!providerOrderRequested || rejected)) {
        try {
          await db.query(
            "UPDATE billing_checkouts SET status='expired' WHERE id=$1 AND status='pending' AND external_id IS NULL",
            [quote]
          )
        } catch {
          logger.error('Could not release the failed upgrade checkout reservation')
          return res.status(503).json({code: 'checkout_pending', error: 'A previous checkout is still pending.'})
        }
      }
      if (providerOrderRequested && !rejected) {
        return res.status(503).json({code: 'checkout_pending', error: 'A previous checkout is still pending.'})
      }
      return res.status(503).json({code: 'upgrade_unavailable', error: 'Failed to start upgrade'})
    }
  })
}
