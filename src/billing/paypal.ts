/**
 * PayPal REST API Client + Single-Flight Token Cache + In-Memory Plan Cache
 */

import {db} from '../supabase'
import {PRICING, isZeroDecimalCurrency, type PaidPlanTier, type Region} from './constants'

const PAYPAL_TIMEOUT_MS = 10_000

let cachedPayPalToken: {token: string; expiresAt: number} | null = null
let inflightTokenPromise: Promise<string> | null = null
let cachedProductId: string | null = null
const planIdCache = new Map<string, string>()

export function paypalBaseUrl(): string {
  return process.env.PAYPAL_SANDBOX === 'true'
    ? 'https://api-m.sandbox.paypal.com'
    : 'https://api-m.paypal.com'
}

/**
 * Single-flight OAuth token getter — prevents thundering herd when
 * multiple concurrent checkouts hit an expired token simultaneously.
 */
export async function getPayPalToken(): Promise<string> {
  if (cachedPayPalToken && Date.now() < cachedPayPalToken.expiresAt - 60_000) {
    return cachedPayPalToken.token
  }
  if (inflightTokenPromise) {
    return inflightTokenPromise
  }

  inflightTokenPromise = (async () => {
    const clientId = process.env.PAYPAL_CLIENT_ID
    const clientSecret = process.env.PAYPAL_CLIENT_SECRET
    if (!clientId || !clientSecret) {
      throw new Error('PayPal credentials are not configured.')
    }
    const res = await fetch(`${paypalBaseUrl()}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(PAYPAL_TIMEOUT_MS)
    })
    const data: any = await res.json().catch(() => ({}))
    if (!res.ok || !data?.access_token) {
      throw new Error('Failed to authenticate with PayPal')
    }
    cachedPayPalToken = {
      token: data.access_token,
      expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000
    }
    return data.access_token as string
  })().finally(() => {
    inflightTokenPromise = null
  })

  return inflightTokenPromise
}

export async function paypalFetch(path: string, method: string, body?: any): Promise<{ok: boolean; status: number; data: any}> {
  const token = await getPayPalToken()
  const res = await fetch(`${paypalBaseUrl()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(PAYPAL_TIMEOUT_MS)
  })
  const data: any = await res.json().catch(() => ({}))
  return {ok: res.ok, status: res.status, data}
}

export async function getOrCreatePayPalProduct(): Promise<string> {
  if (cachedProductId) return cachedProductId

  const existing = await db.query(
    'SELECT product_id FROM paypal_plans WHERE internal_plan_id = $1',
    ['product_prix_ai']
  )
  if (existing.rowCount && existing.rows[0].product_id) {
    cachedProductId = existing.rows[0].product_id as string
    return cachedProductId
  }

  const {ok, data} = await paypalFetch('/v1/catalogs/products', 'POST', {
    name: 'PRIX AI Code Auditor',
    type: 'SERVICE',
    category: 'SOFTWARE'
  })
  if (!ok || !data?.id) throw new Error('Failed to create PayPal product')

  await db.query(
    `INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, 0, 'USD')
     ON CONFLICT (internal_plan_id) DO NOTHING`,
    ['product_prix_ai', data.id, data.id]
  )
  cachedProductId = data.id as string
  return cachedProductId
}

export async function getOrCreatePayPalPlan(plan: PaidPlanTier, region: Region): Promise<string> {
  const effectiveRegion: Region = region === 'IN' ? 'US' : region
  const internalPlanId = `${plan}_paypal_${effectiveRegion}`
  const cached = planIdCache.get(internalPlanId)
  if (cached) return cached

  const existing = await db.query(
    'SELECT paypal_plan_id FROM paypal_plans WHERE internal_plan_id = $1',
    [internalPlanId]
  )
  if (existing.rowCount && existing.rows[0].paypal_plan_id) {
    const id = existing.rows[0].paypal_plan_id as string
    planIdCache.set(internalPlanId, id)
    return id
  }

  const productId = await getOrCreatePayPalProduct()
  const p = PRICING[effectiveRegion][plan]
  const value = isZeroDecimalCurrency(p.currency)
    ? String(Math.round(p.price))
    : (p.price / 100).toFixed(2)
  const {ok, data} = await paypalFetch('/v1/billing/plans', 'POST', {
    product_id: productId,
    name: `PRIX AI ${plan.toUpperCase()} (${effectiveRegion})`,
    status: 'ACTIVE',
    billing_cycles: [
      {
        frequency: {interval_unit: 'MONTH', interval_count: 1},
        tenure_type: 'REGULAR',
        sequence: 1,
        total_cycles: 0,
        pricing_scheme: {fixed_price: {value, currency_code: p.currency}}
      }
    ],
    payment_preferences: {
      auto_bill_outstanding: true,
      payment_failure_threshold: 2
    }
  })
  if (!ok || !data?.id) throw new Error('Failed to create PayPal plan')

  await db.query(
    `INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (internal_plan_id) DO UPDATE SET paypal_plan_id = EXCLUDED.paypal_plan_id`,
    [internalPlanId, data.id, productId, p.price, p.currency]
  )
  planIdCache.set(internalPlanId, data.id)
  return data.id
}
