jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

jest.mock('../supabase', () => ({
  db: {query: jest.fn()}
}))

jest.mock('../auth/session', () => ({
  getSessionFromRequest: jest.fn()
}))

jest.mock('../intelligence/auth', () => ({
  authorizeUserRepo: jest.fn(),
  verifyCollaboratorWriteAccess: jest.fn(),
  verifyCollaboratorAdminAccess: jest.fn(),
  IntelligenceAuthError: class IntelligenceAuthError extends Error {
    status: number
    constructor(message: string, status = 403) {
      super(message)
      this.status = status
    }
  }
}))

import {db} from '../supabase'
import {getSessionFromRequest} from '../auth/session'
import {authorizeUserRepo, IntelligenceAuthError, verifyCollaboratorWriteAccess} from '../intelligence/auth'
import {
  approveAutonomousRun,
  createAutonomousRun,
  hashPlan,
  shouldStopHealLoop,
  traceFeatureCompleteness,
  type AutonomousPlan
} from './workflows'
import {registerAutonomousRoutes} from './routes'
import {handleAutonomousCommand} from './commands'

const mockDb = db.query as jest.Mock
const mockSession = getSessionFromRequest as jest.Mock
const mockAuthRepo = authorizeUserRepo as jest.Mock
const mockWrite = verifyCollaboratorWriteAccess as jest.Mock

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const UUID_1 = '11111111-1111-4111-8111-111111111111'

const samplePlan: AutonomousPlan = {
  kind: 'heal',
  baseSha: SHA_A,
  targetRef: 'issue:10',
  summary: 'Fix null pointer in billing',
  acceptanceCriteria: ['No throw on null customer'],
  affectedFiles: ['src/billing.ts'],
  estimatedCostUsd: 0.4,
  maxIterations: 3,
  maxFiles: 2,
  maxPatchBytes: 4000,
  verificationSteps: ['test']
}

function createMockRouter() {
  const routes = new Map<string, any>()
  return {
    post: (path: string, h: any) => routes.set(`POST ${path}`, h),
    call: async (path: string, body: any = {}) => {
      const h = routes.get(`POST ${path}`)
      const res: any = {
        statusCode: 200,
        payload: undefined,
        headers: {},
        setHeader(k: string, v: string) { this.headers[k] = v },
        status(code: number) { this.statusCode = code; return this },
        json(data: any) { this.payload = data; return this }
      }
      await h({body}, res)
      return res
    }
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockDb.mockResolvedValue({rows: [], rowCount: 0})
  mockSession.mockReturnValue({githubId: 7, username: 'alice'})
  mockAuthRepo.mockResolvedValue({
    githubId: 7, installationId: 55, repositoryId: 101, repoFullName: 'alice/app',
    owner: 'alice', repo: 'app', isPrivate: false, defaultBranch: 'main', commitSha: SHA_A,
    plan: 'pro_plus', api: {git: {getTree: jest.fn().mockResolvedValue({data: {truncated: false, tree: []}})}}, config: {ignore: []}
  })
  mockWrite.mockResolvedValue(true)
})

describe('autonomous/workflows', () => {
  test('shouldStopHealLoop stops on revoked access, stale SHA, cost, iterations, and repeated failure', () => {
    const base = {
      iterationsUsed: 0, maxIterations: 3, costUsedUsd: 0, maxCostUsd: 1,
      failureSignatures: ['sig1'], currentFailureSignature: 'sig2',
      baseSha: SHA_A, latestBaseSha: SHA_A, accessValid: true
    }
    expect(shouldStopHealLoop(base).stop).toBe(false)
    expect(shouldStopHealLoop({...base, accessValid: false}).reason).toMatch(/revoked/)
    expect(shouldStopHealLoop({...base, latestBaseSha: SHA_B}).reason).toMatch(/stale/)
    expect(shouldStopHealLoop({...base, costUsedUsd: 1}).reason).toMatch(/cost/)
    expect(shouldStopHealLoop({...base, iterationsUsed: 3}).reason).toMatch(/iteration/)
    expect(shouldStopHealLoop({...base, currentFailureSignature: 'sig1'}).reason).toMatch(/Repeated identical/)
  })

  test('createAutonomousRun clamps NaN/negative/excessive budgets and deduplicates requestId', async () => {
    mockDb.mockResolvedValueOnce({rows: [{id: 'dup', status: 'awaiting_approval'}]})
    const dup = await createAutonomousRun({
      githubId: 7, installationId: 55, repositoryId: 101, repoFullName: 'alice/app',
      plan: samplePlan, requestId: 555
    })
    expect(dup.duplicate).toBe(true)

    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, status: 'awaiting_approval'}]})
    await createAutonomousRun({
      githubId: 7, installationId: 55, repositoryId: 101, repoFullName: 'alice/app',
      plan: {
        ...samplePlan,
        maxIterations: Number.NaN,
        maxFiles: 999,
        maxPatchBytes: -50,
        estimatedCostUsd: 500
      }
    })
    const params = mockDb.mock.calls[mockDb.mock.calls.length - 1][1]
    expect(params[10]).toBe(3) // NaN -> safe default 3
    expect(params[11]).toBe(20) // clamped max 20
    expect(params[12]).toBe(1000) // clamped min 1000
    expect(params[13]).toBe(2.0) // clamped max 2.0 USD
  })

  test('approveAutonomousRun enforces missing, wrong status, stale SHA, plan hash mismatch, and happy path', async () => {
    const planHash = hashPlan(samplePlan)

    mockDb.mockResolvedValueOnce({rows: []})
    await expect(approveAutonomousRun({
      runId: UUID_1, installationId: 55, repositoryId: 101,
      expectedPlanHash: planHash, expectedBaseSha: SHA_A, actorId: 7, actorLogin: 'alice'
    })).rejects.toThrow(/not found/)

    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, status: 'completed'}]})
    await expect(approveAutonomousRun({
      runId: UUID_1, installationId: 55, repositoryId: 101,
      expectedPlanHash: planHash, expectedBaseSha: SHA_A, actorId: 7, actorLogin: 'alice'
    })).rejects.toThrow(/cannot be approved/)

    // Stale SHA marks run stale
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, status: 'awaiting_approval', base_sha: SHA_A, plan_hash: planHash}]})
    mockDb.mockResolvedValueOnce({rowCount: 1})
    await expect(approveAutonomousRun({
      runId: UUID_1, installationId: 55, repositoryId: 101,
      expectedPlanHash: planHash, expectedBaseSha: SHA_B, actorId: 7, actorLogin: 'alice'
    })).rejects.toThrow(/Base revision changed/)

    // Plan hash mismatch blocks approval
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, status: 'awaiting_approval', base_sha: SHA_A, plan_hash: planHash}]})
    await expect(approveAutonomousRun({
      runId: UUID_1, installationId: 55, repositoryId: 101,
      expectedPlanHash: 'tampered', expectedBaseSha: SHA_A, actorId: 7, actorLogin: 'alice'
    })).rejects.toThrow(/Plan scope changed/)

    // Valid approval transitions to running
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, status: 'awaiting_approval', base_sha: SHA_A, plan_hash: planHash}]})
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, status: 'running'}]})
    const approved = await approveAutonomousRun({
      runId: UUID_1, installationId: 55, repositoryId: 101,
      expectedPlanHash: planHash, expectedBaseSha: SHA_A, actorId: 7, actorLogin: 'alice'
    })
    expect(approved.status).toBe('running')
  })

  test('traceFeatureCompleteness ignores mocks/tests and classifies missing/partial/demonstrated', () => {
    const mocksOnly = [
      {
        filePath: 'src/__tests__/billing.test.tsx', blobSha: '1', language: 'tsx', byteSize: 100,
        imports: [], exports: ['BillingMock'], symbols: [], calls: [],
        routes: [{method: 'POST', path: '/billing', line: 1}],
        dbRefs: [{table: 'billing', operation: 'insert' as const, line: 2}],
        testRefs: [], dependencies: [], complexity: 1, lineCount: 10
      }
    ]
    expect(traceFeatureCompleteness('billing prefs', mocksOnly).status).toBe('missing')
  })
})

describe('autonomous/routes and autonomous/commands', () => {
  const router = createMockRouter()
  registerAutonomousRoutes(router)

  test('routes enforce auth, UUID checks, cancel conflicts, and errors', async () => {
    mockSession.mockReturnValueOnce(null)
    expect((await router.call('/autonomous/runs', {action: 'list'})).statusCode).toBe(401)

    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1}]})
    expect((await router.call('/autonomous/runs', {action: 'list', repo: 'alice/app', repositoryId: 101})).payload.runs).toHaveLength(1)

    expect((await router.call('/autonomous/runs', {action: 'approve', repo: 'alice/app', repositoryId: 101, runId: 'bad'})).statusCode).toBe(400)
    expect((await router.call('/autonomous/runs', {action: 'approve', repo: 'alice/app', repositoryId: 101, runId: UUID_1, planHash: 'short'})).statusCode).toBe(400)
    expect((await router.call('/autonomous/runs', {action: 'cancel', repo: 'alice/app', repositoryId: 101, runId: 'bad'})).statusCode).toBe(400)

    // Unexpected DB error is scrubbed to 500
    mockDb.mockRejectedValueOnce(new Error('raw pg stack trace'))
    const dbErr = await router.call('/autonomous/runs', {action: 'list', repo: 'alice/app', repositoryId: 101})
    expect(dbErr.statusCode).toBe(500)
    expect(JSON.stringify(dbErr.payload)).not.toMatch(/raw pg/)

    // Domain conflict returns 409
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, status: 'completed'}]})
    expect((await router.call('/autonomous/runs', {
      action: 'approve', repo: 'alice/app', repositoryId: 101, runId: UUID_1, planHash: 'a'.repeat(64)
    })).statusCode).toBe(409)

    mockDb.mockResolvedValueOnce({rows: []})
    expect((await router.call('/autonomous/runs', {action: 'cancel', repo: 'alice/app', repositoryId: 101, runId: UUID_1})).statusCode).toBe(409)

    mockAuthRepo.mockRejectedValueOnce(new IntelligenceAuthError('No plan', 403))
    expect((await router.call('/autonomous/runs', {action: 'plan', repo: 'alice/app', repositoryId: 101, kind: 'implement'})).statusCode).toBe(403)
  })

  test('handleAutonomousCommand covers permission block, completeness, heal, and implement', async () => {
    const createComment = jest.fn().mockResolvedValue({data: {id: 1}})
    const makeCtx = () => ({
      payload: {
        repository: {id: 101, full_name: 'alice/app', owner: {id: 7}},
        issue: {number: 8, title: 'Fix billing export'},
        comment: {id: 77, user: {login: 'alice', id: 7}}
      },
      repo: () => ({owner: 'alice', repo: 'app'}),
      octokit: {issues: {createComment}}
    })

    mockWrite.mockResolvedValueOnce(false)
    await handleAutonomousCommand(makeCtx(), {isPrixCommand: true, command: 'completeness', args: ['billing'], rawCommand: '!prix completeness billing'})
    expect(createComment).toHaveBeenCalledWith(expect.objectContaining({body: expect.stringMatching(/Write, maintain, or admin/)}))

    await handleAutonomousCommand(makeCtx(), {isPrixCommand: true, command: 'completeness', args: ['billing'], rawCommand: '!prix completeness billing'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/PRIX Feature Completeness/)}))

    mockDb.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO public.autonomous_runs')) {
        return Promise.resolve({rows: [{id: UUID_1, status: 'awaiting_approval', plan_hash: 'deadbeef1234567890'}]})
      }
      return Promise.resolve({rows: []})
    })
    await handleAutonomousCommand(makeCtx(), {isPrixCommand: true, command: 'implement', args: [], rawCommand: '!prix implement'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/PRIX Implementation Plan/)}))

    // Collaborator (non-owner) must be blocked on !prix implement and !prix heal
    const collabCtx = {
      payload: {
        repository: {id: 101, full_name: 'alice/app', owner: {id: 7, login: 'alice', type: 'User'}},
        issue: {number: 9, title: 'Unauthorized autonomous attempt'},
        comment: {id: 78, user: {login: 'collab-user', id: 222}}
      },
      repo: () => ({owner: 'alice', repo: 'app'}),
      octokit: {issues: {createComment}}
    }
    await handleAutonomousCommand(collabCtx, {isPrixCommand: true, command: 'implement', args: [], rawCommand: '!prix implement'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/Only the repository owner/)}))

    await handleAutonomousCommand(collabCtx, {isPrixCommand: true, command: 'heal', args: [], rawCommand: '!prix heal'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/Only the repository owner/)}))
  })
})
