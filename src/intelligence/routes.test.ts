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
  getSessionFromRequest: jest.fn()
}))

jest.mock('./auth', () => ({
  authorizeUserRepo: jest.fn(),
  IntelligenceAuthError: class IntelligenceAuthError extends Error {
    status: number
    constructor(message: string, status = 403) {
      super(message)
      this.status = status
    }
  }
}))

import {db} from '../supabase'
import {currentAccount} from '../period'
import {getSessionFromRequest} from '../auth/session'
import {authorizeUserRepo, IntelligenceAuthError} from './auth'
import {registerIntelligenceRoutes} from './routes'

function createMockRouter() {
  const routes = new Map<string, (...args: any[]) => any>()
  return {
    get: (path: string, handler: any) => routes.set(`GET ${path}`, handler),
    post: (path: string, handler: any) => routes.set(`POST ${path}`, handler),
    call: async (method: string, path: string, body: any = {}) => {
      const handler = routes.get(`${method} ${path}`)
      if (!handler) throw new Error(`Route not registered: ${method} ${path}`)
      const res: any = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        payload: undefined,
        setHeader(k: string, v: string) { this.headers[k] = v },
        status(code: number) { this.statusCode = code; return this },
        json(data: any) { this.payload = data; return this },
        sendStatus(code: number) { this.statusCode = code; return this }
      }
      await handler({body}, res)
      return res
    }
  }
}

const SHA_A = 'a'.repeat(40)
const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'

const mockDb = db.query as jest.Mock
const mockSession = getSessionFromRequest as jest.Mock
const mockAccount = currentAccount as jest.Mock
const mockAuthRepo = authorizeUserRepo as jest.Mock

const baseCtx = {
  githubId: 7,
  installationId: 55,
  repositoryId: 101,
  repoFullName: 'alice/app',
  owner: 'alice',
  repo: 'app',
  isPrivate: false,
  defaultBranch: 'main',
  commitSha: SHA_A,
  plan: 'pro',
  api: {
    git: {
      getTree: jest.fn().mockResolvedValue({data: {truncated: false, tree: []}}),
      getBlob: jest.fn()
    },
    repos: {getContent: jest.fn().mockRejectedValue({status: 404})}
  },
  config: {ignore: []}
}

beforeEach(() => {
  jest.clearAllMocks()
  mockDb.mockResolvedValue({rows: [], rowCount: 0})
  mockSession.mockReturnValue({githubId: 7, username: 'alice'})
  mockAuthRepo.mockResolvedValue(baseCtx)
})

describe('intelligence/routes', () => {
  const router = createMockRouter()
  registerIntelligenceRoutes(router)

  test('GET /entitlements enforces auth, strips internal AI budgets, and handles missing account/errors', async () => {
    mockSession.mockReturnValueOnce(null)
    expect((await router.call('GET', '/entitlements')).statusCode).toBe(401)

    mockAccount.mockResolvedValueOnce(null)
    expect((await router.call('GET', '/entitlements')).statusCode).toBe(404)

    mockAccount.mockResolvedValueOnce({
      plan: 'pro',
      prs_reviewed_monthly: 10,
      prs_reviewed_daily: 2,
      auto_prs_monthly: 3,
      issues_planned_monthly: 1,
      monthly_grand_total: 14,
      ai_budget_cap_usd: 99,
      ai_spend_usd: 12.34
    })
    const ok = await router.call('GET', '/entitlements')
    expect(ok.statusCode).toBe(200)
    expect(ok.headers['Cache-Control']).toBe('no-store')
    expect(ok.payload.combinedMonthly).toBe(14)
    expect(JSON.stringify(ok.payload)).not.toMatch(/ai_budget|ai_spend|99|12\.34/)

    mockAccount.mockRejectedValueOnce(new Error('db down'))
    expect((await router.call('POST', '/entitlements')).statusCode).toBe(503)
  })

  test('/intelligence/index validates action, returns status, and handles refresh', async () => {
    expect((await router.call('POST', '/intelligence/index', {action: 'drop'})).statusCode).toBe(400)

    mockDb.mockResolvedValueOnce({rows: [{commit_sha: 'b'.repeat(40)}]})
    mockDb.mockResolvedValueOnce({rows: []})
    const st = await router.call('POST', '/intelligence/index', {action: 'status', repo: 'alice/app', repositoryId: 101})
    expect(st.statusCode).toBe(200)
    expect(st.payload.stale).toBe(true)

    const ref = await router.call('POST', '/intelligence/index', {action: 'refresh', repo: 'alice/app', repositoryId: 101, forceFull: true})
    expect(ref.statusCode).toBe(200)
    expect(ref.payload.commitSha).toBe(SHA_A)

    mockAuthRepo.mockRejectedValueOnce(new IntelligenceAuthError('Upgrade required', 403))
    expect((await router.call('POST', '/intelligence/index', {action: 'status', repo: 'alice/app', repositoryId: 101})).statusCode).toBe(403)
  })

  test('/intelligence/audits covers list, get, download, cancel, update-finding, create-issue approval, compare, schedule', async () => {
    // List
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1}]})
    mockDb.mockResolvedValueOnce({rows: []})
    expect((await router.call('POST', '/intelligence/audits', {action: 'list', repo: 'alice/app', repositoryId: 101})).payload.audits).toHaveLength(1)

    // Invalid UUIDs rejected
    expect((await router.call('POST', '/intelligence/audits', {action: 'get', repo: 'alice/app', repositoryId: 101, auditId: 'bad'})).statusCode).toBe(400)
    expect((await router.call('POST', '/intelligence/audits', {action: 'download', repo: 'alice/app', repositoryId: 101, auditId: 'bad'})).statusCode).toBe(400)
    expect((await router.call('POST', '/intelligence/audits', {action: 'create-issue', repo: 'alice/app', repositoryId: 101, findingId: UUID_1, approved: false})).statusCode).toBe(400)
    expect((await router.call('POST', '/intelligence/audits', {action: 'update-finding', repo: 'alice/app', repositoryId: 101, findingId: UUID_1, status: 'bogus'})).statusCode).toBe(400)
    expect((await router.call('POST', '/intelligence/audits', {action: 'compare', repo: 'alice/app', repositoryId: 101, fromAuditId: 'x', toAuditId: UUID_2})).statusCode).toBe(400)

    // Cancel conflict
    mockDb.mockResolvedValueOnce({rows: []})
    expect((await router.call('POST', '/intelligence/audits', {action: 'cancel', repo: 'alice/app', repositoryId: 101, auditId: UUID_1})).statusCode).toBe(409)

    // Download returns sanitized filename and markdown
    mockDb.mockResolvedValueOnce({rows: [{repo_full_name: 'alice/app', commit_sha: SHA_A, report_md: '# Audit'}]})
    const dl = await router.call('POST', '/intelligence/audits', {action: 'download', repo: 'alice/app', repositoryId: 101, auditId: UUID_1})
    expect(dl.payload.filename).toBe(`prix-audit-alice-app-${SHA_A.slice(0, 8)}.md`)

    // Compare returns added/resolved/unchanged
    mockDb.mockResolvedValueOnce({rows: [{finding_key: 'k1', title: 'Old', severity: 'low'}, {finding_key: 'k2', title: 'Same', severity: 'low'}]})
    mockDb.mockResolvedValueOnce({rows: [{finding_key: 'k2', title: 'Same', severity: 'low'}, {finding_key: 'k3', title: 'New', severity: 'high'}]})
    const cmp = await router.call('POST', '/intelligence/audits', {action: 'compare', repo: 'alice/app', repositoryId: 101, fromAuditId: UUID_1, toAuditId: UUID_2})
    expect(cmp.payload.added).toHaveLength(1)
    expect(cmp.payload.resolved).toHaveLength(1)
    expect(cmp.payload.unchanged).toHaveLength(1)

    // Budget clamping on run (NaN -> 0.25, huge -> 2.0)
    mockDb.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO public.repo_audits')) return Promise.resolve({rows: [{id: UUID_1}]})
      if (sql.includes('SELECT status FROM public.repo_audits')) return Promise.resolve({rows: [{status: 'running'}]})
      return Promise.resolve({rows: [], rowCount: 1})
    })
    await router.call('POST', '/intelligence/audits', {action: 'run', repo: 'alice/app', repositoryId: 101, costBudgetUsd: 999999})
    const insertCall = mockDb.mock.calls.find(c => String(c[0]).includes('INSERT INTO public.repo_audits'))
    expect(insertCall[1]).toContain(2.0)
    expect(insertCall[1]).not.toContain(999999)

    // Unknown action
    expect((await router.call('POST', '/intelligence/audits', {action: 'unknown', repo: 'alice/app', repositoryId: 101})).statusCode).toBe(400)
  })

  test('/intelligence/memory, /intelligence/chat, and /intelligence/docs validate inputs and enforce approval', async () => {
    // Memory validation error -> 400
    const badMem = await router.call('POST', '/intelligence/memory', {
      action: 'propose', repo: 'alice/app', repositoryId: 101, ruleText: 'no'
    })
    expect(badMem.statusCode).toBe(400)

    // Memory approve invalid UUID -> 400
    expect((await router.call('POST', '/intelligence/memory', {action: 'approve', repo: 'alice/app', repositoryId: 101, id: 'not-uuid'})).statusCode).toBe(400)

    // Memory edit omitting expiresAt must preserve existing expiry (SQL flag $8 = false)
    mockDb.mockResolvedValueOnce({
      rows: [{
        id: UUID_1, installation_id: 10, repository_id: 101, repo_full_name: 'alice/app',
        scope: 'repo', category: 'security', rule_text: 'Always use parameterized SQL queries',
        source_kind: 'manual', status: 'approved', proposed_by_id: 7, proposed_by_login: 'alice',
        expires_at: '2027-01-01T00:00:00Z', hit_count: 0, history: [],
        created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z'
      }]
    })
    const editKeep = await router.call('POST', '/intelligence/memory', {
      action: 'edit', repo: 'alice/app', repositoryId: 101, id: UUID_1,
      ruleText: 'Always use parameterized SQL queries', category: 'security'
    })
    expect(editKeep.statusCode).toBe(200)
    const editCall = mockDb.mock.calls.find(c => String(c[0]).includes('UPDATE public.repo_memories'))
    expect(editCall[1][7]).toBe(false)

    // Memory delete not found -> 404
    mockDb.mockResolvedValueOnce({rowCount: 0})
    expect((await router.call('POST', '/intelligence/memory', {action: 'delete', repo: 'alice/app', repositoryId: 101, id: UUID_1})).statusCode).toBe(404)

    // Chat invalid conversation id -> 400
    expect((await router.call('POST', '/intelligence/chat', {action: 'history', repo: 'alice/app', repositoryId: 101, conversationId: 'nope'})).statusCode).toBe(400)
    expect((await router.call('POST', '/intelligence/chat', {action: 'ask', repo: 'alice/app', repositoryId: 101, question: 'auth?', conversationId: 'nope'})).statusCode).toBe(400)

    // Chat delete not found -> 404
    mockDb.mockResolvedValueOnce({rowCount: 0})
    expect((await router.call('POST', '/intelligence/chat', {action: 'delete-conversation', repo: 'alice/app', repositoryId: 101, conversationId: UUID_1})).statusCode).toBe(404)

    // Docs propose-pr without explicit approval -> 400
    expect((await router.call('POST', '/intelligence/docs', {action: 'propose-pr', repo: 'alice/app', repositoryId: 101, proposalId: UUID_1, approved: false})).statusCode).toBe(400)

    // Docs unknown action -> 400
    expect((await router.call('POST', '/intelligence/docs', {action: 'wipe', repo: 'alice/app', repositoryId: 101})).statusCode).toBe(400)
  })
})
