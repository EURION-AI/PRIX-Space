jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

jest.mock('../supabase', () => ({
  db: {query: jest.fn()}
}))

jest.mock('../period', () => ({
  currentAccount: jest.fn()
}))

jest.mock('../auth/session', () => ({
  getSessionFromRequest: jest.fn(),
  timingSafeCompare: jest.fn((a: string | undefined, b: string) => a === b)
}))

jest.mock('../billing/ledger', () => ({
  withTransaction: jest.fn(async (fn: any) => fn({query: mockTxQuery}))
}))

jest.mock('../eligibility', () => ({
  verifyEligibility: jest.fn()
}))

jest.mock('./github', () => ({
  authorize: jest.fn(),
  externalChecks: jest.fn(),
  overlay: jest.fn()
}))

const mockTxQuery = jest.fn()

import {db} from '../supabase'
import {currentAccount} from '../period'
import {getSessionFromRequest} from '../auth/session'
import {verifyEligibility} from '../eligibility'
import {authorize, externalChecks, overlay} from './github'
import {mintJobToken} from './actions'
import {
  cancel,
  Denied,
  enqueue,
  expire,
  invalidateVerification,
  online,
  paid,
  publicJob,
  renew,
  settle,
  startDispatch,
  type Job
} from './queue'
import {registerVerification} from './routes'

const mockDb = db.query as jest.Mock
const mockSession = getSessionFromRequest as jest.Mock
const mockAccount = currentAccount as jest.Mock
const mockElig = verifyEligibility as jest.Mock
const mockAuthorize = authorize as jest.Mock
const mockExternal = externalChecks as jest.Mock
const mockOverlay = overlay as jest.Mock

const SECRET = 'c'.repeat(40)
const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'
const UUID_3 = '33333333-3333-4333-8333-333333333333'
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: UUID_1,
    github_id: 7,
    repository_id: 101,
    installation_id: 55,
    actor_id: 7,
    actor: 'alice',
    request_id: 1001,
    pr: 12,
    repo: 'alice/app',
    baseline: SHA_A,
    candidate: SHA_B,
    scope: 'focused',
    policy: {
      runner: 'jest',
      build: false,
      types: true,
      install: false,
      tests: ['src/a.test.ts'],
      focus: ['src/a.test.ts'],
      coverage: false,
      inputs: []
    } as any,
    plan: 'pro',
    lease: UUID_2,
    step: 'preparing',
    state: 'running',
    deadline: new Date(Date.now() + 60_000).toISOString(),
    attempts: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    published: false,
    result: null,
    ...overrides
  }
}

function createMockRouter() {
  const routes = new Map<string, any>()
  return {
    post: (path: string, h: any) => routes.set(`POST ${path}`, h),
    call: async (
      path: string,
      body: any = {},
      headers: Record<string, string> = {}
    ) => {
      const h = routes.get(`POST ${path}`)
      const res: any = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        payload: undefined,
        contentType: '',
        setHeader(k: string, v: string) {
          this.headers[k] = v
        },
        status(code: number) {
          this.statusCode = code
          return this
        },
        type(t: string) {
          this.contentType = t
          return this
        },
        json(data: any) {
          this.payload = data
          return this
        },
        send(data: any) {
          this.payload = data
          return this
        },
        sendStatus(code: number) {
          this.statusCode = code
          return this
        }
      }
      await h({body, headers}, res)
      return res
    }
  }
}

const origSecret = process.env.PRIX_VERIFY_CALLBACK_SECRET
beforeEach(() => {
  jest.clearAllMocks()
  process.env.PRIX_VERIFY_CALLBACK_SECRET = SECRET
  mockDb.mockResolvedValue({rows: [], rowCount: 0})
  mockTxQuery.mockResolvedValue({rows: [], rowCount: 0})
  mockSession.mockReturnValue({githubId: 7, username: 'alice'})
  mockAccount.mockResolvedValue({
    plan: 'pro',
    installation_status: 'connected',
    github_installation_id: 55,
    selected_repos: ['alice/app']
  })
  mockAuthorize.mockResolvedValue({
    api: {
      issues: {
        createComment: jest.fn().mockResolvedValue({}),
        updateComment: jest.fn().mockResolvedValue({})
      }
    },
    repo: {owner: 'alice', repo: 'app'},
    pr: {number: 12},
    token: 'gh-tok'
  })
  mockExternal.mockResolvedValue({ci: 'pass', merge: 'clean'})
  mockOverlay.mockResolvedValue([])
})

afterAll(() => {
  process.env.PRIX_VERIFY_CALLBACK_SECRET = origSecret
})

describe('verification/queue', () => {
  test('paid and online enforce plan tiers and callback secret availability', async () => {
    expect(paid('free')).toBe(false)
    expect(paid('starter')).toBe(false)
    expect(paid('pro')).toBe(true)
    expect(paid('pro_plus')).toBe(true)
    expect(paid('team')).toBe(true)

    expect(await online()).toBe(true)
    process.env.PRIX_VERIFY_CALLBACK_SECRET = 'short'
    const oldSession = process.env.SESSION_SECRET
    const oldApi = process.env.PRIX_API_SECRET
    delete process.env.SESSION_SECRET
    delete process.env.PRIX_API_SECRET
    expect(await online()).toBe(false)
    process.env.SESSION_SECRET = oldSession
    process.env.PRIX_API_SECRET = oldApi
  })

  test('invalidateVerification skips API call when no active jobs exist', async () => {
    const current = jest.fn()
    mockDb.mockResolvedValueOnce({rows: []})
    await invalidateVerification(101, 12, current)
    expect(current).not.toHaveBeenCalled()

    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1}]})
    mockDb.mockResolvedValueOnce({rowCount: 1})
    current.mockResolvedValueOnce({
      base: {sha: SHA_A},
      head: {sha: SHA_B},
      state: 'open'
    })
    await invalidateVerification(101, 12, current)
    expect(current).toHaveBeenCalledTimes(1)
  })

  test('enqueue rejects unconfigured callback, duplicate request, ineligible plan, active PR conflict, and exhausted quota', async () => {
    const req = {
      github_id: 7,
      repository_id: 101,
      installation_id: 55,
      actor_id: 7,
      actor: 'alice',
      request_id: 1001,
      pr: 12,
      repo: 'alice/app',
      baseline: SHA_A,
      candidate: SHA_B,
      scope: 'focused' as const,
      policy: makeJob().policy
    }

    // Callback unconfigured
    process.env.PRIX_VERIFY_CALLBACK_SECRET = 'tiny'
    const oldSession = process.env.SESSION_SECRET
    const oldApi = process.env.PRIX_API_SECRET
    delete process.env.SESSION_SECRET
    delete process.env.PRIX_API_SECRET
    await expect(enqueue(req, false)).rejects.toThrow(Denied)
    process.env.PRIX_VERIFY_CALLBACK_SECRET = SECRET
    process.env.SESSION_SECRET = oldSession
    process.env.PRIX_API_SECRET = oldApi

    // Duplicate request_id returns null without charging
    mockDb.mockResolvedValueOnce({rows: []}) // expire
    mockElig.mockResolvedValueOnce({
      plan: 'pro',
      eligible: true,
      usageLimit: 1000
    })
    mockTxQuery.mockResolvedValueOnce({rows: [{id: UUID_1}]})
    expect(await enqueue(req, false)).toBeNull()

    // Ineligible plan
    mockDb.mockResolvedValueOnce({rows: []})
    mockElig.mockResolvedValueOnce({
      plan: 'starter',
      eligible: true,
      usageLimit: 400
    })
    mockTxQuery.mockResolvedValueOnce({rows: []})
    await expect(enqueue(req, false)).rejects.toThrow(/Pro, Pro\+ or Team/)

    // Active PR conflict
    mockDb.mockResolvedValueOnce({rows: []})
    mockElig.mockResolvedValueOnce({
      plan: 'pro',
      eligible: true,
      usageLimit: 1000
    })
    mockTxQuery.mockResolvedValueOnce({rows: []})
    mockTxQuery.mockResolvedValueOnce({rows: []})
    await expect(enqueue(req, false)).rejects.toThrow(/already in progress/)

    // Quota exhausted atomically
    mockDb.mockResolvedValueOnce({rows: []})
    mockElig.mockResolvedValueOnce({
      plan: 'pro',
      eligible: true,
      usageLimit: 1000
    })
    mockTxQuery.mockResolvedValueOnce({rows: []})
    mockTxQuery.mockResolvedValueOnce({rows: [makeJob()]})
    mockTxQuery.mockResolvedValueOnce({rows: []})
    await expect(enqueue(req, false)).rejects.toThrow(/exhausted/)
  })

  test('startDispatch, renew, settle, cancel, expire, and publicJob sanitize output', async () => {
    mockDb.mockResolvedValueOnce({rowCount: 0}) // cleanup
    mockDb.mockResolvedValueOnce({rows: [makeJob()]})
    const dispatched = await startDispatch(UUID_1)
    expect(dispatched?.id).toBe(UUID_1)

    const pub = publicJob(dispatched!)
    expect(pub).not.toHaveProperty('lease')
    expect(pub).not.toHaveProperty('policy')
    expect(pub).toMatchObject({id: UUID_1, runner: 'jest', repo: 'alice/app'})

    mockDb.mockResolvedValueOnce({rows: [makeJob()]})
    expect((await renew(UUID_1, UUID_2, 'baseline'))?.id).toBe(UUID_1)

    mockDb.mockResolvedValueOnce({rows: [makeJob({state: 'completed'})]})
    expect(
      (await settle(makeJob(), 'completed', 'finished', {ok: true}))?.state
    ).toBe('completed')

    mockDb.mockResolvedValueOnce({rows: [makeJob({state: 'cancelled'})]})
    expect((await cancel(7, UUID_1))?.state).toBe('cancelled')

    await expire()
  })
})

describe('verification/routes', () => {
  const router = createMockRouter()
  registerVerification(router)

  test('/verification/callback enforces per-job HMAC token and handles config, heartbeat, abort, stale lease, and revoked access', async () => {
    const validToken = mintJobToken({
      jobId: UUID_1,
      lease: UUID_2,
      repositoryId: 101,
      deadline: new Date(Date.now() + 300_000)
    })
    const headers = {authorization: 'Bearer ' + validToken}

    // Missing / invalid token -> 403
    expect(
      (await router.call('/verification/callback', {action: 'heartbeat', id: UUID_1}, {}))
        .statusCode
    ).toBe(403)
    expect(
      (
        await router.call(
          '/verification/callback',
          {action: 'heartbeat', id: UUID_1},
          {authorization: 'Bearer wrong'}
        )
      ).statusCode
    ).toBe(403)

    // Token scoped to UUID_1 cannot act on UUID_3
    expect(
      (
        await router.call(
          '/verification/callback',
          {action: 'heartbeat', id: UUID_3, step: 'preparing'},
          headers
        )
      ).statusCode
    ).toBe(403)

    // Invalid body schema -> 400
    expect(
      (
        await router.call(
          '/verification/callback',
          {action: 'heartbeat', id: 'bad'},
          headers
        )
      ).statusCode
    ).toBe(400)

    // Stale lease -> 409
    mockDb.mockResolvedValueOnce({rows: []})
    expect(
      (
        await router.call(
          '/verification/callback',
          {action: 'heartbeat', id: UUID_1, step: 'preparing'},
          headers
        )
      ).statusCode
    ).toBe(409)

    // Valid config returns policy and overlay without global secrets
    mockDb.mockResolvedValueOnce({rows: [makeJob()]})
    mockOverlay.mockResolvedValueOnce([{path: 'src/a.test.ts', content: 'abc'}])
    const cfg = await router.call(
      '/verification/callback',
      {action: 'config', id: UUID_1, step: 'preparing'},
      headers
    )
    expect(cfg.statusCode).toBe(200)
    expect(cfg.payload).toMatchObject({
      id: UUID_1,
      baseline: SHA_A,
      candidate: SHA_B,
      overlay: [{path: 'src/a.test.ts', content: 'abc'}]
    })

    // Valid heartbeat -> 200
    mockDb.mockResolvedValueOnce({rows: [makeJob()]})
    expect(
      (
        await router.call(
          '/verification/callback',
          {action: 'heartbeat', id: UUID_1, step: 'baseline'},
          headers
        )
      ).statusCode
    ).toBe(200)

    // Abort settles partial
    mockDb.mockResolvedValueOnce({rows: [makeJob()]})
    mockDb.mockResolvedValueOnce({rows: [makeJob({state: 'partial'})]})
    expect(
      (
        await router.call(
          '/verification/callback',
          {action: 'abort', id: UUID_1, step: 'reporting'},
          headers
        )
      ).statusCode
    ).toBe(200)

    // Revoked access marks stale and returns 409
    mockDb.mockResolvedValueOnce({rows: [makeJob()]})
    mockAuthorize.mockRejectedValueOnce(new Denied('revoked'))
    mockDb.mockResolvedValueOnce({rows: [makeJob({state: 'stale'})]})
    expect(
      (
        await router.call(
          '/verification/callback',
          {action: 'config', id: UUID_1, step: 'preparing'},
          headers
        )
      ).statusCode
    ).toBe(409)
  })

  test('/verification/jobs enforces session, handles Free tier, list with mode, cancel conflict, and invalid action', async () => {
    mockSession.mockReturnValueOnce(null)
    expect(
      (await router.call('/verification/jobs', {action: 'list'})).statusCode
    ).toBe(401)

    expect(
      (await router.call('/verification/jobs', {action: 'bad'})).statusCode
    ).toBe(400)
    expect(
      (await router.call('/verification/jobs', {action: 'cancel', id: 'bad'}))
        .statusCode
    ).toBe(400)

    // Free user gets disabled empty list
    mockAccount.mockResolvedValueOnce({
      plan: 'free',
      installation_status: 'connected',
      github_installation_id: 55
    })
    const freeRes = await router.call('/verification/jobs', {action: 'list'})
    expect(freeRes.payload).toEqual({
      enabled: false,
      connected: false,
      mode: 'github-actions',
      jobs: []
    })

    // Pro user gets sanitized jobs with github-actions mode
    mockDb.mockResolvedValueOnce({rows: []}) // expire
    mockDb.mockResolvedValueOnce({rows: [makeJob()]})
    const listRes = await router.call('/verification/jobs', {action: 'list'})
    expect(listRes.payload.enabled).toBe(true)
    expect(listRes.payload.connected).toBe(true)
    expect(listRes.payload.mode).toBe('github-actions')
    expect(listRes.payload.jobs).toHaveLength(1)

    // Cancel conflict -> 409
    mockDb.mockResolvedValueOnce({rows: []})
    expect(
      (await router.call('/verification/jobs', {action: 'cancel', id: UUID_1}))
        .statusCode
    ).toBe(409)
  })
})
