/**
 * Deep Security & Concurrency Integration Tests for Auth Routes
 *
 * Executes the real Express route handlers from `src/routes/auth.ts`
 * with mocked DB and GitHub OAuth fetch calls.
 */

const mockQuery = jest.fn()
jest.mock('../supabase', () => ({
  db: {
    query: (...args: any[]) => mockQuery(...args),
    getPool: jest.fn()
  }
}))

import {OAUTH_NEXT_COOKIE_NAME, registerAuthRoutes, sanitizeRelativeNext} from './auth'
import {
  AFFILIATE_COOKIE_NAME,
  OAUTH_STATE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  parseCookies,
  signSessionToken,
  verifySessionToken
} from '../auth/session'
import {PLAN_LIMITS} from '../billing/constants'

type Handler = (req: any, res: any) => any

function createMockRouter() {
  const routes = new Map<string, Handler>()
  return {
    get: (path: string, handler: Handler) => routes.set(`GET ${path}`, handler),
    post: (path: string, handler: Handler) => routes.set(`POST ${path}`, handler),
    call: async (method: string, path: string, reqOverrides: Record<string, any> = {}) => {
      const handler = routes.get(`${method} ${path}`)
      if (!handler) throw new Error(`Route not registered: ${method} ${path}`)
      const headers = new Map<string, any>()
      const res: any = {
        statusCode: 200,
        body: undefined as any,
        redirectUrl: undefined as string | undefined,
        setHeader: (k: string, v: any) => headers.set(k.toLowerCase(), v),
        getHeader: (k: string) => headers.get(k.toLowerCase()),
        status(code: number) {
          this.statusCode = code
          return this
        },
        json(payload: any) {
          this.body = payload
          return this
        },
        redirect(url: string) {
          this.redirectUrl = url
          this.statusCode = 302
          return this
        }
      }
      const req = {headers: {}, query: {}, body: {}, socket: {remoteAddress: '10.0.0.1'}, ...reqOverrides}
      await handler(req, res)
      return res
    }
  }
}

const TEST_SECRET = 'test-auth-flow-signing-secret-32-bytes!'
const originalEnv = process.env
const originalFetch = global.fetch

beforeEach(() => {
  jest.clearAllMocks()
  process.env = {
    ...originalEnv,
    SESSION_SECRET: TEST_SECRET,
    GITHUB_CLIENT_ID: 'gh_client_test',
    GITHUB_CLIENT_SECRET: 'gh_secret_test',
    APP_URL: 'https://www.prixai.xyz',
    IP_SALT: 'test-ip-salt-value',
    NODE_ENV: 'test'
  }
})

afterAll(() => {
  process.env = originalEnv
  global.fetch = originalFetch
})

describe('Auth Route Security & Concurrency Flows', () => {
  const logger = {error: jest.fn()}

  it('issues distinct HttpOnly state cookies for concurrent OAuth starts', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)

    const [r1, r2] = await Promise.all([
      router.call('GET', '/auth/github'),
      router.call('GET', '/auth/github')
    ])

    const c1 = r1.getHeader('set-cookie') as string
    const c2 = r2.getHeader('set-cookie') as string
    expect(c1).toContain('HttpOnly')
    expect(c1).toContain('SameSite=Lax')
    const s1 = parseCookies(c1)[OAUTH_STATE_COOKIE_NAME]
    const s2 = parseCookies(c2)[OAUTH_STATE_COOKIE_NAME]
    expect(s1).toHaveLength(64)
    expect(s2).toHaveLength(64)
    expect(s1).not.toBe(s2)
  })

  it('blocks OAuth callback CSRF attacks with mismatched or missing state', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)
    const fetchSpy = jest.fn()
    global.fetch = fetchSpy as any

    const rMissing = await router.call('GET', '/auth/callback', {
      query: {code: 'abc', state: 'attacker-state'},
      headers: {}
    })
    expect(rMissing.redirectUrl).toContain('error=invalid_state')

    const rMismatch = await router.call('GET', '/auth/callback', {
      query: {code: 'abc', state: 'wrong-state'},
      headers: {cookie: `${OAUTH_STATE_COOKIE_NAME}=expected-state`}
    })
    expect(rMismatch.redirectUrl).toContain('error=invalid_state')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('handles 2 different users signing up simultaneously with zero session clash', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)

    global.fetch = jest.fn(async (url: string, opts?: any) => {
      if (url.includes('oauth/access_token')) {
        const body = JSON.parse(opts.body)
        return {
          ok: true,
          json: async () => ({access_token: body.code === 'code_a' ? 'tok_alice' : 'tok_bob'})
        }
      }
      if (url.endsWith('/user')) {
        const isAlice = opts.headers.Authorization === 'Bearer tok_alice'
        return {
          ok: true,
          json: async () => ({
            id: isAlice ? 101 : 202,
            login: isAlice ? 'alice' : 'bob',
            email: isAlice ? 'alice@example.com' : 'bob@example.com',
            avatar_url: 'https://avatars.example.com/u'
          })
        }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }) as any

    mockQuery.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('INSERT INTO users')) {
        return {
          rowCount: 1,
          rows: [{
            id: `u_${params[1]}`,
            github_id: params[1],
            username: params[2],
            is_new: true,
            github_installation_id: null,
            installation_status: 'disconnected'
          }]
        }
      }
      return {rowCount: 1, rows: []}
    })

    const [resA, resB] = await Promise.all([
      router.call('GET', '/auth/callback', {
        query: {code: 'code_a', state: 'state_alice'},
        headers: {cookie: `${OAUTH_STATE_COOKIE_NAME}=state_alice`}
      }),
      router.call('GET', '/auth/callback', {
        query: {code: 'code_b', state: 'state_bob'},
        headers: {cookie: `${OAUTH_STATE_COOKIE_NAME}=state_bob`}
      })
    ])

    const cookiesA = (resA.getHeader('set-cookie') as string[]).join('; ')
    const cookiesB = (resB.getHeader('set-cookie') as string[]).join('; ')
    const tokA = parseCookies(cookiesA)[SESSION_COOKIE_NAME]
    const tokB = parseCookies(cookiesB)[SESSION_COOKIE_NAME]

    expect(verifySessionToken(tokA, {secret: TEST_SECRET})?.githubId).toBe(101)
    expect(verifySessionToken(tokA, {secret: TEST_SECRET})?.username).toBe('alice')
    expect(verifySessionToken(tokB, {secret: TEST_SECRET})?.githubId).toBe(202)
    expect(verifySessionToken(tokB, {secret: TEST_SECRET})?.username).toBe('bob')
    expect(tokA).not.toBe(tokB)
  })

  it('prevents double-tab referral attribution when xmax=0 returns is_new=false and clears ref cookie', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)

    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('oauth/access_token')) return {ok: true, json: async () => ({access_token: 'tok_x'})}
      return {ok: true, json: async () => ({id: 303, login: 'charlie', email: 'c@example.com'})}
    }) as any

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO users')) {
        return {rowCount: 1, rows: [{id: 'u_303', github_id: 303, username: 'charlie', is_new: false}]}
      }
      return {rowCount: 1, rows: []}
    })

    const res = await router.call('GET', '/auth/callback', {
      query: {code: 'c1', state: 'st1'},
      headers: {cookie: `${OAUTH_STATE_COOKIE_NAME}=st1; ${AFFILIATE_COOKIE_NAME}=friend123`}
    })

    expect(res.redirectUrl).toContain('account_exists_no_referral')
    const referralCalls = mockQuery.mock.calls.filter(c => String(c[0]).includes('INSERT INTO referrals'))
    expect(referralCalls).toHaveLength(0)
    const setCookies = res.getHeader('set-cookie') as string[]
    expect(setCookies.some(c => c.startsWith(`${AFFILIATE_COOKIE_NAME}=;`) && c.includes('Max-Age=0'))).toBe(true)
  })

  it('blocks self-referral attempts for brand-new users', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)

    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('oauth/access_token')) return {ok: true, json: async () => ({access_token: 'tok_self'})}
      return {ok: true, json: async () => ({id: 404, login: 'sneaky', email: 's@example.com'})}
    }) as any

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO users')) {
        return {rowCount: 1, rows: [{id: 'u_404', github_id: 404, username: 'sneaky', is_new: true}]}
      }
      if (sql.includes('SELECT id, github_id, affiliate_code FROM affiliate_users')) {
        // Same github_id as signing-up user -> self-referral!
        return {rowCount: 1, rows: [{id: 'aff_1', github_id: 404, affiliate_code: 'selfcode'}]}
      }
      return {rowCount: 1, rows: []}
    })

    await router.call('GET', '/auth/callback', {
      query: {code: 'c2', state: 'st2'},
      headers: {cookie: `${OAUTH_STATE_COOKIE_NAME}=st2; ${AFFILIATE_COOKIE_NAME}=selfcode`}
    })

    const referralCalls = mockQuery.mock.calls.filter(c => String(c[0]).includes('INSERT INTO referrals'))
    expect(referralCalls).toHaveLength(0)
  })

  it('rejects forged unsigned session cookies on /auth/user and clears all cookies on /auth/logout', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)

    const forgedRes = await router.call('GET', '/auth/user', {
      headers: {cookie: `${SESSION_COOKIE_NAME}=${JSON.stringify({githubId: 1, username: 'admin'})}`}
    })
    expect(forgedRes.statusCode).toBe(401)
    expect(forgedRes.body.authenticated).toBe(false)

    const logoutRes = await router.call('POST', '/auth/logout')
    expect(logoutRes.statusCode).toBe(200)
    const cleared = logoutRes.getHeader('set-cookie') as string[]
    expect(cleared).toHaveLength(3)
    for (const c of cleared) {
      expect(c).toContain('Max-Age=0')
    }
  })

  it('promotes expired plan to queued_plan or downgrades cleanly to free', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)
    const token = signSessionToken({githubId: 505, username: 'dev'}, {secret: TEST_SECRET})

    // Case 1: queued_plan exists -> promote to pro
    mockQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'u_505',
          github_id: 505,
          username: 'dev',
          plan: 'starter',
          queued_plan: 'pro',
          plan_expires_at: '2020-01-01T00:00:00.000Z'
        }]
      })
    .mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'u_505',
          github_id: 505,
          username: 'dev',
          plan: 'pro',
          queued_plan: null,
          last_reset_at:new Date(),last_daily_reset:new Date(),usage_limit_cap: PLAN_LIMITS.pro
        }]
      })

    const promotedRes = await router.call('GET', '/auth/user', {
      headers: {cookie: `${SESSION_COOKIE_NAME}=${token}`}
    })
    expect(promotedRes.statusCode).toBe(200)
    expect(promotedRes.body.user.plan).toBe('pro')
    expect(promotedRes.body.user.usageLimitCap).toBe(PLAN_LIMITS.pro)

    // Case 2: no queued_plan -> downgrade to free
    mockQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'u_505',
          github_id: 505,
          username: 'dev',
          plan: 'pro',
          queued_plan: null,
          plan_expires_at: '2020-01-01T00:00:00.000Z'
        }]
      })
    .mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          id: 'u_505',
          github_id: 505,
          username: 'dev',
          plan: 'free',
          last_reset_at:new Date(),last_daily_reset:new Date(),usage_limit_cap: PLAN_LIMITS.free
        }]
      })

    const downRes = await router.call('GET', '/auth/user', {
      headers: {cookie: `${SESSION_COOKIE_NAME}=${token}`}
    })
    expect(downRes.statusCode).toBe(200)
    expect(downRes.body.user.plan).toBe('free')
    expect(downRes.body.user.usageLimitCap).toBe(PLAN_LIMITS.free)
  })

  it('sanitizes OAuth next redirects and blocks open redirects, loops, and control chars', () => {
    expect(sanitizeRelativeNext('/checkout?plan=pro')).toBe('/checkout?plan=pro')
    expect(sanitizeRelativeNext('/dashboard/settings/billing')).toBe('/dashboard/settings/billing')
    expect(sanitizeRelativeNext('/dashboard?tab=team&invite=abc123')).toBe('/dashboard?tab=team&invite=abc123')
    expect(sanitizeRelativeNext('https://evil.example/phish')).toBeNull()
    expect(sanitizeRelativeNext('//evil.example/phish')).toBeNull()
    expect(sanitizeRelativeNext('/\\evil.example')).toBeNull()
    expect(sanitizeRelativeNext('/login?next=/checkout')).toBeNull()
    expect(sanitizeRelativeNext('/api/auth/logout')).toBeNull()
    expect(sanitizeRelativeNext('/checkout\r\nSet-Cookie: evil=1')).toBeNull()
    expect(sanitizeRelativeNext('/' + 'a'.repeat(600))).toBeNull()
  })

  it('preserves validated checkout next redirect across GitHub OAuth and clears cookie on callback and error', async () => {
    const router = createMockRouter()
    registerAuthRoutes(router, logger)

    const startRes = await router.call('GET', '/auth/github', {
      query: {next: '/checkout?plan=pro&upgrade=true'}
    })
    const startCookies = startRes.getHeader('set-cookie') as string[]
    expect(Array.isArray(startCookies)).toBe(true)
    const parsedStart = parseCookies(startCookies.join('; '))
    expect(parsedStart[OAUTH_NEXT_COOKIE_NAME]).toBe('/checkout?plan=pro&upgrade=true')
    expect(startCookies.some(c => c.startsWith(`${OAUTH_NEXT_COOKIE_NAME}=`) && c.includes('HttpOnly') && c.includes('SameSite=Lax'))).toBe(true)

    const unsafeRes = await router.call('GET', '/auth/github', {
      query: {next: 'https://evil.example/steal'}
    })
    const unsafeCookie = unsafeRes.getHeader('set-cookie') as string
    expect(typeof unsafeCookie).toBe('string')
    expect(unsafeCookie).not.toContain(OAUTH_NEXT_COOKIE_NAME)

    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('oauth/access_token')) return {ok: true, json: async () => ({access_token: 'tok_buyer'})}
      return {ok: true, json: async () => ({id: 707, login: 'buyer', email: 'b@example.com'})}
    }) as any

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO users')) {
        return {
          rowCount: 1,
          rows: [{
            id: 'u_707',
            github_id: 707,
            username: 'buyer',
            is_new: false,
            github_installation_id: null,
            installation_status: 'disconnected'
          }]
        }
      }
      return {rowCount: 1, rows: []}
    })

    const cbRes = await router.call('GET', '/auth/callback', {
      query: {code: 'c_buy', state: 'st_buy'},
      headers: {
        cookie: `${OAUTH_STATE_COOKIE_NAME}=st_buy; ${OAUTH_NEXT_COOKIE_NAME}=${encodeURIComponent('/checkout?plan=pro&upgrade=true')}; ${AFFILIATE_COOKIE_NAME}=ref1`
      }
    })
    expect(cbRes.redirectUrl).toBe('https://www.prixai.xyz/checkout?plan=pro&upgrade=true&message=account_exists_no_referral')
    const cbCookies = cbRes.getHeader('set-cookie') as string[]
    expect(cbCookies.some(c => c.startsWith(`${OAUTH_NEXT_COOKIE_NAME}=;`) && c.includes('Max-Age=0'))).toBe(true)

    const errRes = await router.call('GET', '/auth/callback', {
      query: {code: 'c_bad', state: 'mismatch'},
      headers: {cookie: `${OAUTH_STATE_COOKIE_NAME}=expected; ${OAUTH_NEXT_COOKIE_NAME}=/checkout?plan=pro`}
    })
    expect(errRes.redirectUrl).toContain('error=invalid_state')
    const errCookies = errRes.getHeader('set-cookie') as string[]
    expect(errCookies.some(c => c.startsWith(`${OAUTH_NEXT_COOKIE_NAME}=;`) && c.includes('Max-Age=0'))).toBe(true)
  })
})
