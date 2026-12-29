import {
  PRICING,
  getUpgradeAmountMinor,
  isBlockingActiveSubscription,
  isValidPaidPlan,
  isValidUpgradePair,
  type PaidPlanTier,
  type Region
} from './constants'
import {withTransaction} from './ledger'
import {db} from '../supabase'

export function minor(value: unknown, currency: string): number {
  const digits = currency === 'JPY' ? 0 : 2
  const [whole, frac = ''] = String(value).split('.')
  if (!/^\d+(?:\.\d+)?$/.test(String(value)) || /[1-9]/.test(frac.slice(digits)))
    throw new Error('Invalid payment precision')
  const amount = Number(whole + frac.slice(0, digits).padEnd(digits, '0'))
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid payment amount')
  return amount
}

export function reserveCheckout(
  id: number,
  provider: 'paypal' | 'razorpay',
  plan: PaidPlanTier,
  region: Region,
  upgrade = false,
  fromPlan?: PaidPlanTier
) {
  return withTransaction(async c => {
    const u = (await c.query('SELECT * FROM users WHERE github_id=$1 FOR UPDATE', [id])).rows[0]
    if (!u || (provider === 'paypal' && region === 'IN')) return null
    let upgradeAmount: number | null = null
    let sourcePlan: PaidPlanTier | null = null
    if (upgrade) {
      if (
        !isValidPaidPlan(u.plan) ||
        (fromPlan && u.plan !== fromPlan) ||
        !isValidUpgradePair(u.plan, plan) ||
        !u.subscription_id ||
        u.subscription_provider !== provider ||
        u.subscription_status !== 'active' ||
        !(new Date(u.plan_expires_at).getTime() > Date.now())
      )
        return null
      sourcePlan = u.plan as PaidPlanTier
      upgradeAmount = getUpgradeAmountMinor(sourcePlan, plan, region)
      if (!upgradeAmount) return null
    } else if (isBlockingActiveSubscription(u) || new Date(u.plan_expires_at).getTime() > Date.now())
      return null
    await c.query(
      `UPDATE billing_checkouts SET status='expired' WHERE github_id=$1 AND status='pending'
       AND ((external_id IS NULL AND created_at < now()-interval '30 minutes')
         OR (kind='upgrade' AND (parent_subscription IS DISTINCT FROM $2 OR created_at < $3::timestamptz OR $4::boolean OR (from_plan IS NOT NULL AND from_plan IS DISTINCT FROM $5))))`,
      [id, u.subscription_id, u.plan_started_at, !upgrade, sourcePlan]
    )
    const price = PRICING[region][plan]
    return (
      await c.query(
        `INSERT INTO billing_checkouts(github_id,provider,kind,plan,from_plan,region,amount,currency,parent_subscription)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
        [
          id,
          provider,
          upgrade ? 'upgrade' : 'subscription',
          plan,
          upgrade ? sourcePlan : null,
          region,
          upgrade ? upgradeAmount : price.price,
          price.currency,
          upgrade ? u.subscription_id : null
        ]
      )
    ).rows[0]?.id
  })
}
export async function bindCheckout(id: string, external: string) {
  if (
    !external ||
    !(
      await db.query(
        `UPDATE billing_checkouts SET external_id=$2 WHERE id=$1 AND status='pending' AND external_id IS NULL`,
        [id, external]
      )
    ).rowCount
  )
    throw new Error('Checkout unavailable')
}

export async function resolveOwner(c: any, provider: string, sub: string | null, payment?: string | null) {
  const result = await c.query(
    `SELECT github_id FROM users WHERE subscription_provider=$1 AND subscription_id=$2
    UNION SELECT github_id FROM billing_checkouts WHERE provider=$1 AND external_id=$2
    UNION SELECT github_id FROM revenue_events WHERE provider=$1 AND provider_payment_id=$3`,
    [provider, sub, payment || null]
  )
  if (result.rows.length !== 1 || !result.rows[0].github_id) throw new Error('Unmatched payment, retry')
  return Number(result.rows[0].github_id)
}
