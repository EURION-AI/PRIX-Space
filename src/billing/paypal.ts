/**
 * PayPal REST API Client + Single-Flight Token Cache + In-Memory Plan Cache
 */

import {withTransaction} from './ledger'
import {planKey} from './constants'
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

export async function paypalFetch(
  path: string,
  method: string,
  body?: any
): Promise<{ok: boolean; status: number; data: any}> {
  const token = await getPayPalToken()
  const res = await fetch(`${paypalBaseUrl()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(path.endsWith('/capture') ? {'PayPal-Request-Id': path.split('/').at(-2)!} : {}),
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(PAYPAL_TIMEOUT_MS)
  })
  const data: any = await res.json().catch(() => ({}))
  return {ok: res.ok, status: res.status, data}
}

async function getOrCreatePayPalProduct(client: any): Promise<string> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('prix:paypal:product'))")

  const existing = await client.query('SELECT product_id FROM paypal_plans WHERE internal_plan_id = $1', [
    'product_prix_ai'
  ])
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

  await client.query(
    `INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, 0, 'USD')
     ON CONFLICT (internal_plan_id) DO NOTHING`,
    ['product_prix_ai', data.id, data.id]
  )
  cachedProductId = data.id as string
  return cachedProductId
}

export async function getOrCreatePayPalPlan(plan: PaidPlanTier, region: Region): Promise<string> {
  const effectiveRegion = region
  const internalPlanId = planKey('paypal', plan, region)
  const cached = planIdCache.get(internalPlanId)
  if (cached) return cached
  const result = await withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [internalPlanId])
    const existing = await client.query(
      'SELECT paypal_plan_id FROM paypal_plans WHERE internal_plan_id = $1',
      [internalPlanId]
    )
    if (existing.rowCount && existing.rows[0].paypal_plan_id) {
      const id = existing.rows[0].paypal_plan_id as string
      return id
    }

    const productId = await getOrCreatePayPalProduct(client)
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

    const inserted = await client.query(
      `INSERT INTO paypal_plans (internal_plan_id, paypal_plan_id, product_id, amount, currency)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (internal_plan_id) DO NOTHING`,
      [internalPlanId, data.id, productId, p.price, p.currency]
    )
    if (!inserted.rowCount) {
      const winner = await client.query(
        'SELECT paypal_plan_id FROM paypal_plans WHERE internal_plan_id=$1',
        [internalPlanId]
      )
      if (!winner.rows[0]) throw new Error('Plan unavailable')
      return winner.rows[0].paypal_plan_id
    }
    return data.id
  })
  planIdCache.set(internalPlanId, result)
  return result
}
