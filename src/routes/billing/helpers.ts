import {db} from '../../supabase'
import {
  PRICING,
  getUpgradeAmountMinor,
  type PaidPlanTier,
  type Region
} from '../../billing/constants'
import {razorpayFetch} from '../../billing/razorpay'
import {paypalFetch} from '../../billing/paypal'

export function getAppUrl(): string {
  return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(
    /\/$/,
    ''
  )
}

export function parseJsonSafe(raw: unknown): Record<string, any> {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function shortError(val: unknown, fallback = 'payment_failed'): string {
  const s = String(val || fallback).trim()
  return s.length > 180 ? s.slice(0, 180) : s
}

// Reuse a provider object on retries, including after a lost HTTP response.
// A local timer cannot safely expire a subscription that is still payable remotely.
export async function resumeCheckout(
  res: any,
  id: number,
  provider: string,
  region: Region,
  plan: PaidPlanTier,
  upgrade = false,
  fromPlan?: PaidPlanTier
) {
  const result = await db.query(
    `SELECT * FROM billing_checkouts WHERE github_id=$1 AND status='pending'`,
    [id]
  )
  const q = result?.rows[0]
  const blocked = (message = 'You already have an active subscription. Open Billing to upgrade or manage your current plan.') =>
    res.status(409).json({code: 'checkout_conflict', error: message})
  if (!q) return blocked()
  if (!q.external_id)
    return res.status(409).json({code: 'checkout_pending', error: 'A previous checkout is still pending.'})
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
    return res.status(409).json({code: 'checkout_expired', error: 'Previous checkout expired. Retry checkout.'})
  }
  const effectiveFromPlan: PaidPlanTier | undefined = q.from_plan || fromPlan
  const expectedAmount =
    upgrade && effectiveFromPlan
      ? getUpgradeAmountMinor(effectiveFromPlan, plan, region)
      : PRICING[region][plan].price
  if (
    provider !== q.provider ||
    region !== q.region ||
    plan !== q.plan ||
    upgrade !== order ||
    (fromPlan && q.from_plan && q.from_plan !== fromPlan) ||
    q.currency !== PRICING[region][plan].currency ||
    !expectedAmount ||
    q.amount !== expectedAmount
  ) {
    return blocked('You have an unfinished checkout for a different plan. Complete or wait for it to clear before switching.')
  }
  const identity = order ? {orderId: q.external_id} : {subscriptionId: q.external_id}
  if (provider === 'paypal') {
    const approvalUrl = remote.links?.find(
      (link: any) => link.rel === 'approve' || link.rel === 'payer-action'
    )?.href
    if (!approvalUrl) return blocked()
    return res.json({success: true, provider, ...identity, plan, fromPlan: q.from_plan || null, approvalUrl})
  }
  if (status !== 'created' && !(order && status === 'attempted')) return blocked()
  return res.json({
    success: true,
    provider,
    ...identity,
    plan,
    fromPlan: q.from_plan || null,
    region,
    amount: q.amount,
    currency: q.currency,
    keyId: process.env.RAZORPAY_KEY_ID
  })
}
