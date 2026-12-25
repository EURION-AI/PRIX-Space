/**
 * Razorpay REST API Client + In-Memory Plan Cache
 */

import {db} from '../supabase'
import {PRICING, type PaidPlanTier, type Region} from './constants'

const RAZORPAY_TIMEOUT_MS = 10_000
const planIdCache = new Map<string, string>()

function razorpayAuthHeader(): string {
  const keyId = process.env.RAZORPAY_KEY_ID
  const keySecret = process.env.RAZORPAY_KEY_SECRET
  if (!keyId || !keySecret) {
    throw new Error('Razorpay credentials are not configured.')
  }
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`
}

export async function razorpayFetch(path: string, method: string, body?: any): Promise<any> {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: razorpayAuthHeader(),
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS)
  })
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data?.error?.description || `Razorpay API error (${res.status})`)
  }
  return data
}

export async function getOrCreateRazorpayPlan(plan: PaidPlanTier, region: Region): Promise<string> {
  const internalPlanId = `${plan}_${region}`
  const cached = planIdCache.get(internalPlanId)
  if (cached) return cached

  const existing = await db.query(
    'SELECT razorpay_plan_id FROM razorpay_plans WHERE internal_plan_id = $1',
    [internalPlanId]
  )
  if (existing.rowCount && existing.rows[0].razorpay_plan_id) {
    const id = existing.rows[0].razorpay_plan_id as string
    planIdCache.set(internalPlanId, id)
    return id
  }

  const p = PRICING[region][plan]
  const created = await razorpayFetch('/plans', 'POST', {
    period: 'monthly',
    interval: 1,
    item: {
      name: `PRIX AI ${plan.toUpperCase()} (${region})`,
      amount: p.price,
      currency: p.currency,
      description: `Monthly PRIX AI ${plan} subscription`
    }
  })

  await db.query(
    `INSERT INTO razorpay_plans (internal_plan_id, razorpay_plan_id, amount, currency)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (internal_plan_id) DO UPDATE SET razorpay_plan_id = EXCLUDED.razorpay_plan_id`,
    [internalPlanId, created.id, p.price, p.currency]
  )
  planIdCache.set(internalPlanId, created.id)
  return created.id
}
