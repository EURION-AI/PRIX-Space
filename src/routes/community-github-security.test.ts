/**
 * Deep Security & Logic Tests for GitHub User Routes & Community Routes
 *
 * Covers:
 *   - FREE_MAX_REPOS = 5 enforcement
 *   - Repo name injection / path validation
 *   - Fail-closed GitHub installation ownership check
 *   - Atomic affiliate claim (409 double-claim, 403 insufficient referrals)
 *   - Regression: pro_plus / team users claiming a starter/pro reward NEVER get downgraded!
 *   - Feedback email & message validation
 */

const mockDbQuery = jest.fn()
const mockClientQuery = jest.fn()
const mockClientRelease = jest.fn()

jest.mock('../supabase', () => ({
  db: {
    query: (...args: any[]) => mockDbQuery(...args),
    getPool: () => ({
      connect: async () => ({
        query: mockClientQuery,
        release: mockClientRelease
      })
    })
  }
}))

jest.mock('../mount', () => ({
  handleMount: jest.fn(),
  createInstallationOctokit: jest.fn()
}))

import {registerGithubRoutes} from './github-routes'
import {registerCommunityRoutes} from './community'
import {GH_TOKEN_COOKIE_NAME} from './auth'
import {SESSION_COOKIE_NAME, encryptSecretCookie, signSessionToken} from '../auth/session'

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
        setHeader: jest.fn(),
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

const TEST_SECRET = 'test-community-gh-signing-secret-32b!!'
const originalEnv = process.env
const originalFetch = global.fetch

function authHeaders(githubId = 888, ghToken?: string) {
  const tok = signSessionToken({githubId, username: 'devuser'}, {secret: TEST_SECRET})
  const parts = [`${SESSION_COOKIE_NAME}=${tok}`]
  if (ghToken) {
    parts.push(`${GH_TOKEN_COOKIE_NAME}=${encryptSecretCookie(ghToken, {secret: TEST_SECRET})}`)
  }
  return {cookie: parts.join('; ')}
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env = {
    ...originalEnv,
    SESSION_SECRET: TEST_SECRET,
    NODE_ENV: 'test'
  }
})

afterAll(() => {
  process.env = originalEnv
  global.fetch = originalFetch
})

describe('GitHub Routes Security & Logical Guards', () => {
  const logger = {error: jest.fn()}

  it('rejects malformed repo names (XSS / traversal / injection attempts)', async () => {
    const router = createMockRouter()
    registerGithubRoutes(router, logger)

    for (const badRepo of ['../etc/passwd', 'owner/repo/extra', 'owner/<script>', 'noslash', '']) {
      const res = await router.call('POST', '/github/select-repo', {
        headers: authHeaders(888),
        body: {repo: badRepo, action: 'add'}
      })
      expect(res.statusCode).toBe(400)
    }
  })

  it('enforces FREE_MAX_REPOS = 5 strictly on free accounts', async () => {
    const router = createMockRouter()
    registerGithubRoutes(router, logger)

    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{
        plan: 'free',
        selected_repos: ['a/1', 'a/2', 'a/3', 'a/4', 'a/5'],
        github_installation_id: null
      }]
    })

    const res = await router.call('POST', '/github/select-repo', {
      headers: authHeaders(888),
      body: {repo: 'a/6', action: 'add'}
    })
    expect(res.statusCode).toBe(403)
    expect(res.body.code).toBe('repo_limit_reached')
    expect(res.body.limit).toBe(5)
    expect(res.body.error).toContain('5')
  })

  it.each(['free', 'starter'])(
    'returns private_repo_restricted when %s plan tries to enable a private repo',
    async plan => {
      const router = createMockRouter()
      registerGithubRoutes(router, logger)

      mockDbQuery.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{plan, selected_repos: [], github_installation_id: 9999}]
      })
      global.fetch = jest.fn(async (url: any) => {
        if (String(url).includes('/repositories')) {
          return {
            ok: true,
            json: async () => ({
              repositories: [
                {id: 123, full_name: 'devuser/secret-app', private: true, owner: {id: 888}}
              ]
            })
          }
        }
        return {
          ok: true,
          json: async () => ({
            installations: [
              {id: 9999, account: {id: 888}, app_slug: 'prix-ai-automation', suspended_at: null}
            ]
          })
        }
      }) as any

      const res = await router.call('POST', '/github/select-repo', {
        headers: authHeaders(888, 'gho_valid_user_tok'),
        body: {repo: 'devuser/secret-app', action: 'add', repositoryId: 123}
      })
      expect(res.statusCode).toBe(403)
      expect(res.body.code).toBe('private_repo_restricted')
      expect(res.body.requiredPlan).toBe('pro')
      expect(res.body.plan).toBe(plan)
    }
  )

  it('allows pro plan to enable a private repo they own', async () => {
    const router = createMockRouter()
    registerGithubRoutes(router, logger)

    mockDbQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{plan: 'pro', selected_repos: [], github_installation_id: 9999}]
      })
      .mockResolvedValueOnce({rowCount: 1, rows: [{github_id: 888}]})
    global.fetch = jest.fn(async (url: any) => {
      if (String(url).includes('/repositories')) {
        return {
          ok: true,
          json: async () => ({
            repositories: [
              {id: 123, full_name: 'devuser/secret-app', private: true, owner: {id: 888}}
            ]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          installations: [
            {id: 9999, account: {id: 888}, app_slug: 'prix-ai-automation', suspended_at: null}
          ]
        })
      }
    }) as any

    const res = await router.call('POST', '/github/select-repo', {
      headers: authHeaders(888, 'gho_valid_user_tok'),
      body: {repo: 'devuser/secret-app', action: 'add', repositoryId: 123}
    })
    expect(res.statusCode).toBe(200)
    expect(res.body.selectedRepos).toEqual(['devuser/secret-app'])
  })

  it('fails closed when installationId+repositoryId is set without a GitHub token cookie', async () => {
    const router = createMockRouter()
    registerGithubRoutes(router, logger)

    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{plan: 'pro', selected_repos: [], github_installation_id: 42}]
    })

    const res = await router.call('POST', '/github/select-repo', {
      headers: authHeaders(888), // no ghToken cookie
      body: {repo: 'org/repo', action: 'add', repositoryId: 12345}
    })
    expect(res.statusCode).toBe(401)
  })

  it('blocks selecting a repo under an installation the user does not own', async () => {
    const router = createMockRouter()
    registerGithubRoutes(router, logger)

    mockDbQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{plan: 'pro', selected_repos: [], github_installation_id: 9999}]
    })
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({installations: [{id: 1111}, {id: 2222}]})
    })) as any

    const res = await router.call('POST', '/github/select-repo', {
      headers: authHeaders(888, 'gho_valid_user_tok'),
      body: {repo: 'victim/secret', action: 'add', repositoryId: 12345}
    })
    expect(res.statusCode).toBe(403)
  })
})

describe('Community & Affiliate Security & Regression Tests', () => {
  const logger = {error: jest.fn()}

  it('blocks double reward claims (409) and insufficient referrals (403)', async () => {
    const router = createMockRouter()
    registerCommunityRoutes(router, logger)

    // Already claimed -> 409
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM affiliate_users')) {
        return {rowCount: 1, rows: [{id: 'a1', reward_claimed: true, paid_referral_count: 10}]}
      }
      return {rowCount: 1, rows: []}
    })
    const dupRes = await router.call('POST', '/affiliate/claim', {
      headers: authHeaders(888),
      body: {plan: 'pro'}
    })
    expect(dupRes.statusCode).toBe(409)

    // Not enough paid referrals -> 403
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM affiliate_users')) {
        return {rowCount: 1, rows: [{id: 'a1', reward_claimed: false, paid_referral_count: 0}]}
      }
      return {rowCount: 1, rows: []}
    })
    const lowRes = await router.call('POST', '/affiliate/claim', {
      headers: authHeaders(888),
      body: {plan: 'pro'}
    })
    expect(lowRes.statusCode).toBe(403)
  })

  it('queues starter/pro reward instead of downgrading pro_plus or team subscribers', async () => {
    const router = createMockRouter()
    registerCommunityRoutes(router, logger)

    for (const currentPlan of ['pro_plus', 'team']) {
      mockClientQuery.mockClear()
      mockClientQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM affiliate_users')) {
          return {rowCount: 1, rows: [{id: 'a1', reward_claimed: false, paid_referral_count: 99}]}
        }
        if (sql.includes('SELECT plan, plan_expires_at, subscription_provider, subscription_id, subscription_status FROM users')) {
          return {rowCount: 1, rows: [{plan: currentPlan, plan_expires_at: '2027-01-01T00:00:00.000Z', subscription_status: 'none'}]}
        }
        return {rowCount: 1, rows: []}
      })

      const res = await router.call('POST', '/affiliate/claim', {
        headers: authHeaders(888),
        body: {plan: 'pro'}
      })
      expect(res.statusCode).toBe(200)
      const queueUpdate = mockClientQuery.mock.calls.find(c =>
        String(c[0]).includes('SET queued_plan = $1')
      )
      expect(queueUpdate).toBeDefined()
      const overwriteUpdate = mockClientQuery.mock.calls.find(c =>
        String(c[0]).includes('SET plan = $1')
      )
      expect(overwriteUpdate).toBeUndefined()
    }
  })

  it('blocks claim during active managed sub (409) but allows after expiry', async () => {
    const router = createMockRouter()
    registerCommunityRoutes(router, logger)

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM affiliate_users')) {
        return {rowCount: 1, rows: [{id: 'a1', reward_claimed: false, paid_referral_count: 5}]}
      }
      if (sql.includes('FROM users')) {
        return {
          rowCount: 1,
          rows: [{plan: 'pro', subscription_provider: 'razorpay', subscription_id: 'sub_1', subscription_status: 'active'}]
        }
      }
      return {rowCount: 0, rows: []}
    })
    const activeRes = await router.call('POST', '/affiliate/claim', {
      headers: authHeaders(888),
      body: {plan: 'pro'}
    })
    expect(activeRes.statusCode).toBe(409)

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM affiliate_users')) {
        return {rowCount: 1, rows: [{id: 'a1', reward_claimed: false, paid_referral_count: 5}]}
      }
      if (sql.includes('FROM users')) {
        return {
          rowCount: 1,
          rows: [{plan: 'free', subscription_provider: 'razorpay', subscription_id: 'sub_old', subscription_status: 'expired'}]
        }
      }
      return {rowCount: 0, rows: []}
    })
    const expiredRes = await router.call('POST', '/affiliate/claim', {
      headers: authHeaders(888),
      body: {plan: 'pro'}
    })
    expect(expiredRes.statusCode).toBe(200)
  })

  it('validates feedback message length and email format', async () => {
    const router = createMockRouter()
    registerCommunityRoutes(router, logger)

    const shortRes = await router.call('POST', '/feedback', {body: {message: 'hi'}})
    expect(shortRes.statusCode).toBe(400)

    const badEmailRes = await router.call('POST', '/feedback', {
      body: {message: 'Valid feedback message', email: 'not-an-email'}
    })
    expect(badEmailRes.statusCode).toBe(400)
  })
})
