import {db} from '../../supabase'
import {getSessionFromRequest} from '../../auth/session'
import {razorpayFetch} from '../../billing/razorpay'
import {paypalFetch} from '../../billing/paypal'
import {schedulePostUpgradeRenewal} from '../../billing/renewal-switch'
import {isValidPaidPlan} from '../../billing/constants'

export function registerSubscriptionRoutes(router: any, logger: {error: (msg: string) => void}): void {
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

  // ─── RETRY POST-UPGRADE RENEWAL SWITCH (BOTH PROVIDERS) ───
  router.post('/subscription/retry-renewal-switch', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT plan, subscription_id, subscription_provider, subscription_status, renewal_switch_plan FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const user = userRes.rows[0]
      if (
        !user?.subscription_id ||
        !['razorpay', 'paypal'].includes(user.subscription_provider) ||
        user.subscription_status !== 'active'
      ) {
        return res.status(400).json({error: 'No active managed subscription eligible for renewal switch.'})
      }
      const targetPlan = user.renewal_switch_plan || user.plan
      if (!isValidPaidPlan(targetPlan)) {
        return res.status(400).json({error: 'No upgraded plan to schedule.'})
      }
      const result = await schedulePostUpgradeRenewal(
        session.githubId,
        user.subscription_provider,
        user.subscription_id,
        targetPlan
      )
      return res.json({success: true, renewalSwitch: result})
    } catch (err: any) {
      logger.error(`Retry Renewal Switch Error: ${err.message}`)
      return res.status(500).json({error: 'Could not schedule renewal switch. Please try again.'})
    }
  })
}
