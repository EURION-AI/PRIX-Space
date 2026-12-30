/**
 * Deep Security & Logic Integration Tests for Billing Routes
 *
 * Tests auth walls, IDOR blocks, plan spoofing, upgrade eligibility,
 * webhook HMAC & idempotency, pro_plus/team renewal regression,
 * open-redirect protection, and single-flight PayPal token caching.
 */

const mockDbQuery = jest.fn()
const mockClientQuery = jest.fn()
const mockClientRelease = jest.fn()
const mockConnect = jest.fn(async () => ({
  query: mockClientQuery,
  release: mockClientRelease
}))

jest.mock('../supabase', () => ({
  db: {
    query: (...args: any[]) => mockDbQuery(...args),
    getPool: () => ({connect: mockConnect})
  }
}))

import * as crypto from 'crypto'
import {registerBillingRoutes} from './billing'
import {getPayPalToken} from '../billing/paypal'
import {SESSION_COOKIE_NAME, signSessionToken} from '../auth/session'

type Handler = (req: any, res: any) => any

function createMockRouter() {
  const routes = new Map<string, Handler>()
  return {
    get: (path: string, handler: Handler) => routes.set(`GET ${path}`, handler),
    post: (path: string, handler: Handler) => routes.set(`POST ${path}`, handler),
    call: async (method: string, path: string, reqOverrides: Record<string, any> = {}) => {
      const handler = routes.get(`${method} ${path}`)
      if (!handler) throw new Error(`Route not registered: ${method} ${path}`)
      const res: any = {
        statusCode: 200,
        body: undefined as any,
        status(code: number) {
          this.statusCode = code
          return this
        },
        json(payload: any) {
          this.body = payload
          return this
        }
      }
      await handler({headers: {}, query: {}, body: {}, ...reqOverrides}, res)
      return res
    }
  }
}

const TEST_SECRET = 'test-billing-signing-secret-32-chars!!'
const RZP_SECRET = 'rzp_secret_for_tests'
const RZP_WEBHOOK_SECRET = 'rzp_whsec_for_tests'
const originalEnv = process.env
const originalFetch = global.fetch

function authCookie(githubId = 777, username = 'buyer') {
  const tok = signSessionToken({githubId, username}, {secret: TEST_SECRET})
  return {cookie: `${SESSION_COOKIE_NAME}=${tok}`}
}

beforeEach(() => {
  jest.clearAllMocks()
  mockDbQuery.mockReset().mockResolvedValue({rows: [], rowCount: 0})
  mockClientQuery.mockReset()
  process.env = {
    ...originalEnv,
    SESSION_SECRET: TEST_SECRET,
    RAZORPAY_KEY_ID: 'rzp_test_id',
    RAZORPAY_KEY_SECRET: RZP_SECRET,
    RAZORPAY_WEBHOOK_SECRET: RZP_WEBHOOK_SECRET,
    PAYPAL_CLIENT_ID: 'pp_test_id',
    PAYPAL_CLIENT_SECRET: 'pp_test_secret',
    PAYPAL_SANDBOX: 'true',
    APP_URL: 'https://www.prixai.xyz',
    NODE_ENV: 'test'
  }
})

afterAll(() => {
  process.env = originalEnv
  global.fetch = originalFetch
})

function mockSettlement(
  sub: string,
  plan: string,
  amount: number,
  provider = 'razorpay',
  current = sub,
  status = 'paid'
) {
  mockClientQuery.mockImplementation(async (sql: string) => {
    const record = {github_id: 777, plan, subscription_provider: provider, subscription_id: current}
    if (sql.includes('SELECT github_id FROM users') || sql.includes('SELECT * FROM users'))
      return {rows: [record], rowCount: 1}
    if (sql.includes('SELECT * FROM billing_checkouts'))
      return {
        rowCount: 1,
        rows: [
          {
            id: 'q',
            kind: 'subscription',
            amount,
            currency: provider === 'paypal' ? 'USD' : 'INR',
            plan,
            status
          }
        ]
      }
    return {rowCount: 1, rows: []}
  })
}
function mockCheckout(user: any) {
  mockClientQuery.mockImplementation(async (sql: string) => ({
    rowCount: 1,
    rows: [
      sql.includes('SELECT * FROM users')
        ? user
        : {id: 'quote', paypal_plan_id: 'P-123', razorpay_plan_id: 'plan_pro_in'}
    ]
  }))
}
const period = Math.floor(Date.now() / 1000) + 2592000

describe('Billing Security & Logic Guarantees', () => {
  const logger = {error: jest.fn()}

  it.each([401, 403])('releases an unbound Razorpay reservation after provider status %s', async status => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    mockCheckout({plan: 'free'})
    global.fetch = jest.fn(async () =>
      Response.json({error: {description: 'Authentication failed'}}, {status})
    ) as any

    const result = await router.call('POST', '/razorpay/checkout', {
      headers: authCookie(),
      body: {plan: 'pro', region: 'IN'}
    })
    expect(result.statusCode).toBe(503)
    expect(result.body.code).toBe('checkout_unavailable')
    expect(mockDbQuery).toHaveBeenCalledWith(
      expect.stringContaining("WHERE id=$1 AND status='pending' AND external_id IS NULL"),
      ['quote']
    )
  })

  it('keeps the Razorpay reservation when subscription creation times out', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    mockCheckout({plan: 'free'})
    global.fetch = jest.fn(async () => {
      throw new Error('Request timed out')
    }) as any

    const result = await router.call('POST', '/razorpay/checkout', {
      headers: authCookie(),
      body: {plan: 'pro', region: 'IN'}
    })
    expect(result.statusCode).toBe(503)
    expect(result.body.code).toBe('checkout_pending')
    expect(mockDbQuery).not.toHaveBeenCalled()
  })

  it('releases the reservation on Razorpay 429 rate-limit responses', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT * FROM users')) return {rows: [{plan: 'free'}]}
      if (sql.includes('INSERT INTO billing_checkouts')) return {rows: [{id: 'quote-429'}]}
      if (sql.includes('SELECT razorpay_plan_id')) return {rowCount: 1, rows: [{razorpay_plan_id: 'plan_pro'}]}
      return {rows: []}
    })
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 429,
      json: async () => ({error: {description: 'Too many requests'}})
    })) as any

    const result = await router.call('POST', '/razorpay/checkout', {
      headers: authCookie(),
      body: {plan: 'pro', region: 'IN'}
    })
    expect(result.statusCode).toBe(503)
    expect(result.body.code).toBe('checkout_unavailable')
    expect(mockDbQuery).toHaveBeenCalledWith(
      expect.stringContaining("status='expired'"),
      ['quote-429']
    )
  })

  it('distinguishes an unbound pending checkout from a managed-subscription conflict', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    mockClientQuery.mockImplementation(async (sql: string) =>
      sql.includes('SELECT * FROM users') ? {rows: [{plan: 'free'}]} : {rows: []}
    )
    mockDbQuery.mockResolvedValue({rows: [{external_id: null}], rowCount: 1})
    const result = await router.call('POST', '/razorpay/checkout', {
      headers: authCookie(),
      body: {plan: 'pro', region: 'IN'}
    })
    expect(result.statusCode).toBe(409)
    expect(result.body.code).toBe('checkout_pending')
  })

  it('rejects ALL unauthenticated billing mutation requests with 401', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    const fetchSpy = jest.fn()
    global.fetch = fetchSpy as any

    const protectedRoutes = [
      '/razorpay/checkout',
      '/razorpay/verify-payment',
      '/razorpay/verify-upgrade',
      '/razorpay/cancel-subscription',
      '/paypal/checkout',
      '/paypal/verify-payment',
      '/paypal/capture-upgrade',
      '/paypal/cancel-subscription',
      '/subscription/upgrade'
    ]

    const results = await Promise.all(protectedRoutes.map(r => router.call('POST', r)))
    for (const r of results) {
      expect(r.statusCode).toBe(401)
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('blocks IDOR and plan spoofing on Razorpay verify-payment', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    const sig = crypto.createHmac('sha256', RZP_SECRET).update('pay_1|sub_1').digest('hex')

    // Case 1: valid HMAC, but subscription belongs to ANOTHER user (999 !== 777)
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({id: 'sub_1', plan_id: 'plan_team', notes: {userId: '999'}})
    })) as any

    const idorRes = await router.call('POST', '/razorpay/verify-payment', {
      headers: authCookie(777),
      body: {
        razorpay_payment_id: 'pay_1',
        razorpay_subscription_id: 'sub_1',
        razorpay_signature: sig,
        plan: 'team',
        region: 'IN'
      }
    })
    expect(idorRes.statusCode).toBe(403)

    // Case 2: owner matches, but client claims `team` while Razorpay sub is `starter`
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({id: 'sub_1', plan_id: 'plan_starter', notes: {userId: '777'}})
    })) as any
    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{razorpay_plan_id: 'plan_team', amount: 159900, currency: 'INR'}]
    })

    const spoofRes = await router.call('POST', '/razorpay/verify-payment', {
      headers: authCookie(777),
      body: {
        razorpay_payment_id: 'pay_1',
        razorpay_subscription_id: 'sub_1',
        razorpay_signature: sig,
        plan: 'team',
        region: 'IN'
      }
    })
    expect(spoofRes.statusCode).toBe(400)
  })

  it('blocks non-Starter users from discounted Starter -> Pro upgrade pricing', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    for (const plan of ['free', 'pro', 'pro_plus', 'team']) {
      mockDbQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{plan, subscription_id: 'sub_x', subscription_provider: 'razorpay'}]
      })
      const res = await router.call('POST', '/subscription/upgrade', {
        headers: authCookie(777),
        body: {region: 'US'}
      })
      expect(res.statusCode).toBe(403)
    }
  })

  it('blocks PayPal capture-upgrade IDOR and non-upgrade orders BEFORE calling /capture', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    const fetchMock = jest.fn(async (url: string, opts?: any) => {
      if (url.includes('/v1/oauth2/token')) {
        return {ok: true, status: 200, json: async () => ({access_token: 'pp_tok', expires_in: 3600})}
      }
      if (url.includes('/v2/checkout/orders/ORDER_IDOR') && (!opts?.method || opts.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'APPROVED',
            purchase_units: [{custom_id: JSON.stringify({userId: 999, upgrade: 'starter_to_pro'})}]
          })
        }
      }
      if (url.includes('/v2/checkout/orders/ORDER_FAKE') && (!opts?.method || opts.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'APPROVED',
            purchase_units: [{custom_id: JSON.stringify({userId: 777, upgrade: 'something_else'})}]
          })
        }
      }
      throw new Error(`Unexpected call: ${url}`)
    })
    global.fetch = fetchMock as any

    const idorRes = await router.call('POST', '/paypal/capture-upgrade', {
      headers: authCookie(777),
      body: {orderId: 'ORDER_IDOR'}
    })
    expect(idorRes.statusCode).toBe(403)

    const fakeRes = await router.call('POST', '/paypal/capture-upgrade', {
      headers: authCookie(777),
      body: {orderId: 'ORDER_FAKE'}
    })
    expect(fakeRes.statusCode).toBe(400)

    // Ensure /capture was NEVER invoked for either attack
    const captureCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/capture'))
    expect(captureCalls).toHaveLength(0)
  })

  it('rejects Razorpay webhooks with bad HMAC, deduplicates replays, and preserves pro_plus/team on renewal', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    const payload = {
      event: 'subscription.charged',
      payload: {
        payment: {entity: {status: 'captured', id: 'pay_renew_1', amount: 159900, currency: 'INR'}},
        subscription: {
          entity: {current_end: period, id: 'sub_team_1', notes: {userId: '777', plan: 'team'}}
        }
      }
    }
    const rawBody = Buffer.from(JSON.stringify(payload))
    const validSig = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(rawBody).digest('hex')

    // Bad HMAC -> 401
    const badRes = await router.call('POST', '/razorpay/webhook', {
      headers: {'x-razorpay-signature': 'deadbeef'},
      rawBody,
      body: payload
    })
    expect(badRes.statusCode).toBe(401)

    // First delivery -> preserves `team` (regression test against old starter downgrade!)
    mockSettlement('sub_team_1', 'team', 159900)
    const okRes = await router.call('POST', '/razorpay/webhook', {
      headers: {'x-razorpay-signature': validSig},
      rawBody,
      body: payload
    })
    expect(okRes.statusCode).toBe(200)
    expect(okRes.body.received).toBe(true)
    const updateCall = mockClientQuery.mock.calls.find(c => String(c[0]).includes('UPDATE users'))
    expect(updateCall?.[1]?.[0]).toBe('team')

    // Duplicate replay -> short-circuits cleanly
    mockClientQuery.mockClear()
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO processed_webhooks')) return {rowCount: 0, rows: []}
      return {rowCount: 1, rows: []}
    })
    const dupRes = await router.call('POST', '/razorpay/webhook', {
      headers: {'x-razorpay-signature': validSig},
      rawBody,
      body: payload
    })
    expect(dupRes.statusCode).toBe(200)
    expect(dupRes.body.duplicate).toBe(true)
    expect(mockClientQuery.mock.calls.some(c => String(c[0]).includes('UPDATE users'))).toBe(false)
  })

  it('prevents cross-provider cancel (PayPal user cannot cancel via Razorpay endpoint)', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{subscription_id: 'I-PP123', subscription_provider: 'paypal'}]
    })

    const res = await router.call('POST', '/razorpay/cancel-subscription', {
      headers: authCookie(777)
    })
    expect(res.statusCode).toBe(400)
  })

  it('sanitizes malicious open-redirect returnUrl/cancelUrl in PayPal checkout', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    mockCheckout({subscription_id: null})
    mockDbQuery
      .mockResolvedValueOnce({rowCount: 1, rows: [{paypal_plan_id: 'P-123'}]})
      .mockResolvedValue({rowCount: 1, rows: []})

    let capturedBody: any = null
    global.fetch = jest.fn(async (url: string, opts?: any) => {
      if (url.includes('/v1/oauth2/token')) {
        return {ok: true, status: 200, json: async () => ({access_token: 'pp_tok', expires_in: 3600})}
      }
      capturedBody = JSON.parse(opts.body)
      return {
        ok: true,
        status: 201,
        json: async () => ({
          id: 'I-SUB',
          links: [{rel: 'approve', href: 'https://www.sandbox.paypal.com/approve'}]
        })
      }
    }) as any

    const res = await router.call('POST', '/paypal/checkout', {
      headers: authCookie(777),
      body: {
        plan: 'pro',
        region: 'US',
        returnUrl: 'https://evil-phish.com/steal',
        cancelUrl: 'javascript:alert(1)'
      }
    })
    expect(res.statusCode).toBe(200)
    expect(capturedBody.application_context.return_url).toBe(
      'https://www.prixai.xyz/checkout/success?plan=pro&region=US'
    )
    expect(capturedBody.application_context.cancel_url).toBe('https://www.prixai.xyz/checkout/cancel')
  })

  it('deduplicates concurrent PayPal OAuth token requests with single-flight caching', async () => {
    // Isolate module state so previous cached token doesn't mask the concurrency test
    jest.resetModules()
    const freshPaypal = require('../billing/paypal')
    let tokenHits = 0
    global.fetch = jest.fn(async () => {
      tokenHits++
      await new Promise(r => setTimeout(r, 15))
      return {ok: true, status: 200, json: async () => ({access_token: 'dedup_tok', expires_in: 3600})}
    }) as any

    const tokens = await Promise.all(Array.from({length: 10}, () => freshPaypal.getPayPalToken()))
    expect(tokenHits).toBe(1)
    expect(tokens.every((t: string) => t === 'dedup_tok')).toBe(true)
    void getPayPalToken
  })

  it('blocks double-billing (409) when active/paused/past_due, allows restart after cancel_at_period_end', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()
    for (const status of ['active', 'paused', 'past_due']) {
      mockCheckout({subscription_id: 'sub_live', subscription_status: status, plan_expires_at: future})
      const rzpRes = await router.call('POST', '/razorpay/checkout', {
        headers: authCookie(777),
        body: {plan: 'pro', region: 'IN'}
      })
      expect(rzpRes.statusCode).toBe(409)

      mockCheckout({subscription_id: 'I-LIVE', subscription_status: status, plan_expires_at: future})
      const ppRes = await router.call('POST', '/paypal/checkout', {
        headers: authCookie(777),
        body: {plan: 'pro', region: 'US'}
      })
      expect(ppRes.statusCode).toBe(409)
    }

    // Allowed when cancel_at_period_end
    mockCheckout({
      subscription_id: 'sub_old',
      subscription_status: 'cancel_at_period_end',
      plan_expires_at: new Date(0)
    })
    mockDbQuery
      .mockResolvedValueOnce({rowCount: 1, rows: [{razorpay_plan_id: 'plan_pro_in'}]})
      .mockResolvedValue({rowCount: 1, rows: []})
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({id: 'sub_new'})
    })) as any

    const restartRes = await router.call('POST', '/razorpay/checkout', {
      headers: authCookie(777),
      body: {plan: 'pro', region: 'IN'}
    })
    expect(restartRes.statusCode).toBe(200)
    expect(restartRes.body.subscriptionId).toBe('sub_new')
  })

  it('uses unified idempotency key between verify-payment and subscription.charged webhook', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    const sig = crypto.createHmac('sha256', RZP_SECRET).update('pay_same|sub_same').digest('hex')
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        id: 'sub_same',
        current_end: period,
        status: 'captured',
        amount: 49900,
        currency: 'INR',
        plan_id: 'plan_pro_in',
        notes: {userId: '777', plan: 'pro'}
      })
    })) as any
    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{razorpay_plan_id: 'plan_pro_in', amount: 49900, currency: 'INR'}]
    })
    mockSettlement('sub_same', 'pro', 49900, 'razorpay', 'sub_same', 'pending')

    const verifyRes = await router.call('POST', '/razorpay/verify-payment', {
      headers: authCookie(777),
      body: {
        razorpay_payment_id: 'pay_same',
        razorpay_subscription_id: 'sub_same',
        razorpay_signature: sig,
        plan: 'pro',
        region: 'IN'
      }
    })
    expect(verifyRes.statusCode).toBe(200)
    const verifyInsert = mockClientQuery.mock.calls.find(c =>
      String(c[0]).includes('INSERT INTO revenue_events')
    )
    expect(verifyInsert?.[1]?.[6]).toBe('pay_same')
    expect(mockClientQuery.mock.calls.some(c => String(c[0]).includes('UPDATE referrals'))).toBe(true)

    // Now webhook arrives for the exact same payment -> must use IDENTICAL eventId
    mockClientQuery.mockClear()
    mockSettlement('sub_same', 'pro', 49900)
    const impl = mockClientQuery.getMockImplementation()!
    mockClientQuery.mockImplementation(async (sql: string) =>
      sql.includes('INSERT INTO revenue_events') ? {rowCount: 0} : impl(sql)
    )
    const payload = {
      event: 'subscription.charged',
      payload: {
        payment: {entity: {status: 'captured', id: 'pay_same', amount: 49900, currency: 'INR'}},
        subscription: {entity: {current_end: period, id: 'sub_same', notes: {userId: '777', plan: 'pro'}}}
      }
    }
    const rawBody = Buffer.from(JSON.stringify(payload))
    const whSig = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(rawBody).digest('hex')
    const whRes = await router.call('POST', '/razorpay/webhook', {
      headers: {'x-razorpay-signature': whSig},
      rawBody,
      body: payload
    })
    expect(whRes.statusCode).toBe(200)
    expect(mockClientQuery.mock.calls.some(c => String(c[0]).includes('UPDATE users'))).toBe(false)
    const whInsert = mockClientQuery.mock.calls.find(c =>
      String(c[0]).includes('INSERT INTO processed_webhooks')
    )
    expect(whInsert?.[1]?.[0]).toBe('rzp_pay_pay_same')
  })

  it('preserves upgraded Pro plan when old Starter Razorpay subscription renews', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)

    mockSettlement('sub_starter_old', 'starter', 24900, 'razorpay', 'new_subscription')
    const payload = {
      event: 'subscription.charged',
      payload: {
        payment: {entity: {status: 'captured', id: 'pay_upg_ren', amount: 24900, currency: 'INR'}},
        subscription: {
          entity: {current_end: period, id: 'sub_starter_old', notes: {userId: '777', plan: 'starter'}}
        }
      }
    }
    const rawBody = Buffer.from(JSON.stringify(payload))
    const whSig = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(rawBody).digest('hex')

    const res = await router.call('POST', '/razorpay/webhook', {
      headers: {'x-razorpay-signature': whSig},
      rawBody,
      body: payload
    })
    expect(res.statusCode).toBe(500)
    expect(mockClientQuery.mock.calls.some(c => String(c[0]).includes('UPDATE users'))).toBe(false)
    expect(mockClientQuery).toHaveBeenCalledWith('ROLLBACK')
  })

  it('handles Razorpay pause, resume, and cancel while retaining subscription_id for stale-webhook safety', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    global.fetch = jest.fn(async () => ({ok: true, json: async () => ({status: 'paused'})})) as any

    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{subscription_id: 'sub_1', subscription_provider: 'razorpay', subscription_status: 'active'}]
    })
    mockDbQuery.mockResolvedValueOnce({rowCount: 1, rows: []})
    const pauseRes = await router.call('POST', '/razorpay/pause-subscription', {headers: authCookie(777)})
    expect(pauseRes.statusCode).toBe(200)
    expect(pauseRes.body.status).toBe('paused')

    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{subscription_id: 'sub_1', subscription_provider: 'razorpay', subscription_status: 'paused'}]
    })
    mockDbQuery.mockResolvedValueOnce({rowCount: 1, rows: []})
    const resumeRes = await router.call('POST', '/razorpay/resume-subscription', {headers: authCookie(777)})
    expect(resumeRes.statusCode).toBe(200)
    expect(resumeRes.body.status).toBe('active')

    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{subscription_id: 'sub_1', subscription_provider: 'razorpay', subscription_status: 'active'}]
    })
    mockDbQuery.mockResolvedValueOnce({rowCount: 1, rows: []})
    const cancelRes = await router.call('POST', '/razorpay/cancel-subscription', {headers: authCookie(777)})
    expect(cancelRes.statusCode).toBe(200)
    expect(cancelRes.body.status).toBe('cancel_at_period_end')
    const cancelSql = String(mockDbQuery.mock.calls[mockDbQuery.mock.calls.length - 1][0])
    expect(cancelSql).not.toContain('subscription_id = NULL')
    expect(cancelSql).toContain('cancel_at_period_end = TRUE')
  })

  it('handles PayPal PAYMENT.SALE.COMPLETED renewal via billing_agreement_id lookup', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, logger)
    process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-ID'

    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/v1/oauth2/token')) {
        return {ok: true, status: 200, json: async () => ({access_token: 'pp_tok', expires_in: 3600})}
      }
      if (url.includes('/verify-webhook-signature')) {
        return {ok: true, status: 200, json: async () => ({verification_status: 'SUCCESS'})}
      }
      if (url.includes('/subscriptions/I-SUB-777'))
        return {
          ok: true,
          json: async () => ({billing_info: {next_billing_time: new Date(period * 1000).toISOString()}})
        }
      throw new Error('Unexpected fetch')
    }) as any

    mockSettlement('I-SUB-777', 'pro_plus', 899, 'paypal')

    const res = await router.call('POST', '/paypal/webhook', {
      headers: {
        'paypal-transmission-id': 'tx1',
        'paypal-transmission-time': '2026-12-26T00:00:00Z',
        'paypal-cert-url': 'https://api.sandbox.paypal.com/cert',
        'paypal-auth-algo': 'SHA256withRSA',
        'paypal-transmission-sig': 'sig'
      },
      body: {
        id: 'EVT-1',
        event_type: 'PAYMENT.SALE.COMPLETED',
        resource: {
          id: 'SALE1',
          billing_agreement_id: 'I-SUB-777',
          amount: {total: '8.99', currency: 'USD'}
        }
      }
    })
    expect(res.statusCode).toBe(200)
    const updateCall = mockClientQuery.mock.calls.find(c => String(c[0]).includes('UPDATE users'))
    expect(updateCall?.[1]?.[0]).toBe('pro_plus')
    const revCall = mockClientQuery.mock.calls.find(c =>
      String(c[0]).includes('INSERT INTO revenue_events')
    )
    expect(revCall?.[1]?.[0]).toBe('subscription_renewed')
    expect(revCall?.[1]?.[1]).toBe(899)
  })
})

describe('payment confirmation contracts', () => {
  test('PayPal approval alone never grants access', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, {error: jest.fn()})
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.includes('/oauth2/')
          ? {access_token: 'test', expires_in: 3600}
          : {status: 'APPROVED', plan_id: 'p', custom_id: JSON.stringify({userId: 777})}
    })) as any
    mockDbQuery.mockResolvedValueOnce({rows: [{paypal_plan_id: 'p'}]}).mockResolvedValueOnce({rowCount: 0})
    const res = await router.call('POST', '/paypal/verify-payment', {
      headers: authCookie(),
      body: {subscription_id: 'sub', plan: 'pro', region: 'US'}
    })
    expect(res.statusCode).toBe(202)
    expect(res.body).toEqual({success: false, pending: true})
    expect(mockConnect).not.toHaveBeenCalled()
  })
  test('JPY upgrade capture settles the bound order once', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, {error: jest.fn()})
    const amount = {value: '450', currency_code: 'JPY'}
    const unit = {amount, custom_id: JSON.stringify({userId: 777, upgrade: 'starter_to_pro'})}
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.includes('/oauth2/')
          ? {access_token: 'test', expires_in: 3600}
          : url.endsWith('/capture')
            ? {
                status: 'COMPLETED',
                purchase_units: [{payments: {captures: [{status: 'COMPLETED', id: 'capture', amount}]}}]
              }
            : {status: 'APPROVED', purchase_units: [unit]}
    })) as any
    mockDbQuery.mockResolvedValueOnce({rowCount: 1, rows: [{status: 'pending'}]})
    mockClientQuery.mockImplementation(async (sql: string) => ({
      rowCount: 1,
      rows: sql.includes('SELECT * FROM users')
        ? [
            {
              plan: 'starter',
              subscription_id: 's',
              subscription_provider: 'paypal',
              plan_expires_at: new Date(Date.now() + 86400000)
            }
          ]
        : [
            {
              parent_subscription: 's',
              plan: 'pro',
              amount: 450,
              currency: 'JPY',
              kind: 'upgrade',
              status: 'pending'
            }
          ]
    }))
    const res = await router.call('POST', '/paypal/capture-upgrade', {
      headers: authCookie(),
      body: {orderId: 'order'}
    })
    expect(res.body).toMatchObject({success: true, plan: 'pro'})
    const ledger = mockClientQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO revenue_events'))
    expect(ledger).toHaveLength(1)
    expect(ledger[0][1].slice(0, 3)).toEqual(['subscription_upgraded', 450, 'JPY'])
  })

  test('Razorpay pro -> pro_plus upgrade computes ₹250 difference and releases unbound row on 429', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, {error: jest.fn()})
    const future = new Date(Date.now() + 20 * 86400000).toISOString()

    // Success path
    mockDbQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{plan: 'pro', subscription_id: 'sub_pro', subscription_provider: 'razorpay', subscription_status: 'active', plan_expires_at: future}]
      })
      .mockResolvedValueOnce({rowCount: 1, rows: []})
    mockClientQuery.mockImplementation(async (sql: string) => ({
      rowCount: 1,
      rows: [
        sql.includes('SELECT * FROM users')
          ? {plan: 'pro', subscription_id: 'sub_pro', subscription_provider: 'razorpay', subscription_status: 'active', plan_expires_at: future}
          : {id: 'quote_upg_1'}
      ]
    }))
    let createdPayload: any = null
    global.fetch = jest.fn(async (_url: string, opts?: any) => {
      createdPayload = JSON.parse(opts.body)
      return {ok: true, status: 200, json: async () => ({id: 'order_pro_plus'})}
    }) as any

    const okRes = await router.call('POST', '/subscription/upgrade', {
      headers: authCookie(777),
      body: {plan: 'pro_plus', region: 'IN', provider: 'razorpay'}
    })
    expect(okRes.statusCode).toBe(200)
    expect(okRes.body).toMatchObject({success: true, provider: 'razorpay', fromPlan: 'pro', plan: 'pro_plus', amount: 25000, currency: 'INR', orderId: 'order_pro_plus'})
    expect(createdPayload.amount).toBe(25000)
    expect(createdPayload.notes.upgrade).toBe('pro_to_pro_plus')

    // Downgrade blocked (pro -> starter)
    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{plan: 'pro', subscription_id: 'sub_pro', subscription_provider: 'razorpay', subscription_status: 'active', plan_expires_at: future}]
    })
    const downRes = await router.call('POST', '/subscription/upgrade', {
      headers: authCookie(777),
      body: {plan: 'starter', region: 'IN', provider: 'razorpay'}
    })
    expect(downRes.statusCode).toBe(403)
    expect(downRes.body.code).toBe('upgrade_ineligible')

    // Razorpay 429 releases unbound reservation
    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{plan: 'pro', subscription_id: 'sub_pro', subscription_provider: 'razorpay', subscription_status: 'active', plan_expires_at: future}]
    })
    mockClientQuery.mockImplementation(async (sql: string) => ({
      rowCount: 1,
      rows: [
        sql.includes('SELECT * FROM users')
          ? {plan: 'pro', subscription_id: 'sub_pro', subscription_provider: 'razorpay', subscription_status: 'active', plan_expires_at: future}
          : {id: 'quote_upg_429'}
      ]
    }))
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 429,
      json: async () => ({error: {description: 'Too many requests'}})
    })) as any
    const rlRes = await router.call('POST', '/subscription/upgrade', {
      headers: authCookie(777),
      body: {plan: 'team', region: 'IN', provider: 'razorpay'}
    })
    expect(rlRes.statusCode).toBe(503)
    expect(rlRes.body.code).toBe('upgrade_unavailable')
    expect(mockDbQuery).toHaveBeenCalledWith(expect.stringContaining("status='expired'"), ['quote_upg_429'])
  })

  test('Razorpay verify-upgrade validates from_plan/plan match and returns settled target plan', async () => {
    const router = createMockRouter()
    registerBillingRoutes(router, {error: jest.fn()})
    const sig = crypto.createHmac('sha256', RZP_SECRET).update('ord_team|pay_team').digest('hex')
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        id: 'ord_team',
        status: 'paid',
        amount: 110000,
        currency: 'INR',
        notes: {userId: '777', upgrade: 'pro_to_team'}
      })
    })) as any
    // Mismatched checkout row (pro_to_pro_plus vs order pro_to_team) -> 400
    mockDbQuery.mockResolvedValueOnce({rowCount: 1, rows: [{from_plan: 'pro', plan: 'pro_plus'}]})
    const mismatchRes = await router.call('POST', '/razorpay/verify-upgrade', {
      headers: authCookie(777),
      body: {razorpay_order_id: 'ord_team', razorpay_payment_id: 'pay_team', razorpay_signature: sig}
    })
    expect(mismatchRes.statusCode).toBe(400)

    // Matching checkout row -> succeeds with plan: 'team'
    mockDbQuery.mockResolvedValueOnce({rowCount: 1, rows: [{from_plan: 'pro', plan: 'team'}]})
    mockClientQuery.mockImplementation(async (sql: string) => ({
      rowCount: 1,
      rows: sql.includes('SELECT * FROM users')
        ? [{plan: 'pro', subscription_id: 'sub_p', subscription_provider: 'razorpay', subscription_status: 'active', plan_started_at: new Date(Date.now() - 10000), plan_expires_at: new Date(Date.now() + 86400000)}]
        : [{id: 'q', parent_subscription: 'sub_p', from_plan: 'pro', plan: 'team', amount: 110000, currency: 'INR', kind: 'upgrade', status: 'pending', created_at: new Date()}]
    }))
    const okRes = await router.call('POST', '/razorpay/verify-upgrade', {
      headers: authCookie(777),
      body: {razorpay_order_id: 'ord_team', razorpay_payment_id: 'pay_team', razorpay_signature: sig}
    })
    expect(okRes.statusCode).toBe(200)
    expect(okRes.body).toMatchObject({success: true, plan: 'team'})
  })
})
