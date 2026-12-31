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

jest.mock('../intelligence/auth', () => ({
  authorizeUserRepo: jest.fn(),
  verifyCollaboratorWriteAccess: jest.fn(),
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
import {authorizeUserRepo, verifyCollaboratorWriteAccess} from '../intelligence/auth'
import {
  addSchemaSource,
  connectRepoToWorkspace,
  createWorkspace,
  deleteWorkspace,
  disconnectSchemaSource,
  listWorkspaces,
  setRepoApproval
} from './workspaces'
import {registerConnectedRoutes} from './routes'
import {handleConnectedCommand} from './commands'
import {assessReleaseReadiness, formatReleaseReadinessMarkdown} from './release-readiness'
import {reviewSqlMigrations} from './database-review'
import {analyzeImpact, formatImpactForPrComment} from './impact'
import {compareContracts, extractConsumerCallsFromPatches, extractImpactTargetsFromPrFiles} from './contracts'

const mockDb = db.query as jest.Mock
const mockAccount = currentAccount as jest.Mock
const mockSession = getSessionFromRequest as jest.Mock
const mockAuthRepo = authorizeUserRepo as jest.Mock
const mockWrite = verifyCollaboratorWriteAccess as jest.Mock

const SHA_A = 'a'.repeat(40)
const UUID_1 = '11111111-1111-4111-8111-111111111111'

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
  mockAccount.mockResolvedValue({plan: 'pro_plus', installation_status: 'connected', github_installation_id: 55})
  mockAuthRepo.mockResolvedValue({
    githubId: 7, installationId: 55, repositoryId: 101, repoFullName: 'alice/api',
    owner: 'alice', repo: 'api', isPrivate: false, defaultBranch: 'main', commitSha: SHA_A,
    plan: 'pro_plus', api: {git: {getTree: jest.fn().mockResolvedValue({data: {truncated: false, tree: []}})}}, config: {ignore: []}
  })
  mockWrite.mockResolvedValue(true)
})

describe('connected/workspaces', () => {
  test('validates names, blocks credentials in schema metadata, and handles CRUD', async () => {
    await expect(createWorkspace({githubId: 7, installationId: 55, name: 'x'})).rejects.toThrow(/at least 2/)
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, name: 'Main App'}]})
    expect((await createWorkspace({githubId: 7, installationId: 55, name: 'Main App'})).name).toBe('Main App')

    // listWorkspaces empty fast-path
    mockDb.mockResolvedValueOnce({rows: []})
    expect(await listWorkspaces(7, 55)).toEqual([])

    // listWorkspaces joins repos & schema sources
    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1, name: 'Main'}]})
    mockDb.mockResolvedValueOnce({rows: [{workspace_id: UUID_1, repo_full_name: 'alice/api'}]})
    mockDb.mockResolvedValueOnce({rows: [{workspace_id: UUID_1, provider: 'supabase'}]})
    const wsList = await listWorkspaces(7, 55)
    expect(wsList[0].repositories).toHaveLength(1)
    expect(wsList[0].schemaSources).toHaveLength(1)

    // connectRepoToWorkspace rejects unauthorized workspace
    mockDb.mockResolvedValueOnce({rows: []})
    await expect(connectRepoToWorkspace({
      workspaceId: UUID_1, githubId: 7, installationId: 55, repositoryId: 101,
      repoFullName: 'alice/api', role: 'producer', permissionScope: 'read_contracts', isPrivate: false
    })).rejects.toThrow(/unauthorized/)

    // addSchemaSource blocks passwords, secrets, service_role, and postgres:// strings
    for (const bad of [
      {password: 'hunter2'},
      {url: 'postgres://user:pass@host/db'},
      {key: 'service_role_abc'},
      {api_secret: 'xyz'}
    ]) {
      await expect(addSchemaSource({
        workspaceId: UUID_1, githubId: 7, installationId: 55, provider: 'supabase', label: 'bad', metadataSnapshot: bad
      })).rejects.toThrow(/must not contain credentials/)
    }

    mockDb.mockResolvedValueOnce({rows: [{id: UUID_1}]})
    mockDb.mockResolvedValueOnce({rows: [{id: 's1', access_mode: 'read_only_metadata'}]})
    const schema = await addSchemaSource({
      workspaceId: UUID_1, githubId: 7, installationId: 55, provider: 'supabase', label: 'Tables',
      metadataSnapshot: {tables: ['users', 'orders']}
    })
    expect(schema.access_mode).toBe('read_only_metadata')

    mockDb.mockResolvedValueOnce({rows: [{approval_status: 'revoked'}]})
    expect((await setRepoApproval({workspaceId: UUID_1, repositoryId: 101, githubId: 7, status: 'revoked'})).approval_status).toBe('revoked')
    mockDb.mockResolvedValueOnce({rowCount: 1})
    expect(await disconnectSchemaSource('s1', 7)).toBe(true)
    mockDb.mockResolvedValueOnce({rowCount: 1})
    expect(await deleteWorkspace(UUID_1, 7)).toBe(true)
  })
})

describe('connected/release-readiness, database-review, impact, contracts edge cases', () => {
  test('assessReleaseReadiness detects stale timestamps across all evidence types with dynamic maxAgeHours', () => {
    const now = Date.parse('2026-12-27T12:00:00.000Z')
    const staleTs = '2026-12-26T20:00:00.000Z' // 16h ago
    const report = assessReleaseReadiness({
      repoFullName: 'alice/api',
      commitSha: SHA_A,
      environment: 'production',
      buildPassed: true,
      testsPassed: true,
      testsSource: 'sandbox',
      contractsStatus: 'compatible',
      migrationsApplied: true,
      authFlowVerified: true,
      billingSandboxVerified: true,
      envConfigured: true,
      rollbackPlanDocumented: true,
      maxAgeHours: 12,
      evidenceTimestamps: {
        build: staleTs,
        tests: staleTs,
        contracts: staleTs,
        migrations: staleTs,
        auth: staleTs
      }
    }, now)
    expect(report.status).toBe('incomplete')
    expect(report.missingEvidence).toEqual(expect.arrayContaining([
      'Build evidence is stale (>12h).',
      'Test evidence is stale (>12h).',
      'API contract evidence is stale (>12h).',
      'Database migration evidence is stale (>12h).',
      'Authentication evidence is stale (>12h).'
    ]))
    expect(report.manualChecks.some(c => c.includes('sandbox/simulated'))).toBe(true)
    expect(formatReleaseReadinessMarkdown('alice/api', SHA_A, report)).toContain('Missing Evidence (5)')
  })

  test('reviewSqlMigrations catches RLS gaps, SECURITY DEFINER, auth.role(), DROP TABLE/COLUMN, and drift', () => {
    const res = reviewSqlMigrations(
      [{
        filePath: 'supabase/migrations/001.sql',
        sql: [
          'CREATE TABLE public.invoices (id uuid PRIMARY KEY);',
          'DROP TABLE legacy_tmp;',
          'ALTER TABLE invoices DROP COLUMN old_col;',
          'CREATE FUNCTION fn() RETURNS void SECURITY DEFINER AS $$ BEGIN END; $$;',
          "CREATE POLICY p ON invoices USING (auth.role() = 'authenticated');",
          'CREATE INDEX idx_inv ON invoices(id);'
        ].join('\n')
      }],
      {
        provider: 'supabase',
        hasQueryEvidenceForTables: new Set(['invoices']),
        applicationReferencedTables: new Set(['ghost_table'])
      }
    )
    expect(res.findings.some(f => f.severity === 'critical' && f.category === 'rls')).toBe(true)
    expect(res.findings.some(f => f.title.includes('DROP TABLE'))).toBe(true)
    expect(res.findings.some(f => f.title.includes('DROP COLUMN'))).toBe(true)
    expect(res.findings.some(f => f.title.includes('SECURITY DEFINER'))).toBe(true)
    expect(res.findings.some(f => f.title.includes('auth.role()'))).toBe(true)
    expect(res.findings.some(f => f.category === 'index' && f.classification === 'confirmed')).toBe(true)
    expect(res.findings.some(f => f.category === 'schema-drift')).toBe(true)
  })

  test('impact redacts private repo details in public PR comments and excludes unapproved links', () => {
    const report = analyzeImpact({
      sourceRepo: 'alice/public-sdk',
      sourceIsPrivate: false,
      changedTargets: ['billing', 'x'], // 'x' filtered (<2 chars)
      localEntries: [],
      linkedRepos: [
        {
          repoFullName: 'alice/secret-core',
          isPrivate: true,
          approved: true,
          entries: [{
            filePath: 'src/private-billing.ts', blobSha: '1', language: 'typescript', byteSize: 100,
            imports: ['billing'], exports: [], symbols: [], calls: [], routes: [], dbRefs: [], testRefs: [], dependencies: [], complexity: 1, lineCount: 10
          }]
        },
        {
          repoFullName: 'alice/unapproved',
          isPrivate: false,
          approved: false,
          entries: [{
            filePath: 'src/nope.ts', blobSha: '2', language: 'typescript', byteSize: 100,
            imports: ['billing'], exports: [], symbols: [], calls: [], routes: [], dbRefs: [], testRefs: [], dependencies: [], complexity: 1, lineCount: 10
          }]
        }
      ]
    })
    expect(report.affectedCrossRepo).toHaveLength(1)
    expect(report.redactedPrivateCount).toBe(1)
    const comment = formatImpactForPrComment(report, false)
    expect(comment).not.toContain('secret-core')
    expect(comment).not.toContain('private-billing.ts')
    expect(comment).toContain('Privacy notice')
  })

  test('compareContracts returns incomplete when both empty and catches method mismatch', () => {
    expect(compareContracts([], []).status).toBe('incomplete')
    const cmp = compareContracts(
      [{method: 'POST', path: '/api/items/:id', line: 5, filePath: 'src/api.ts'}],
      [{method: 'GET', path: '/items/[itemId]', line: 9, filePath: 'app/page.tsx', declared: true}]
    )
    expect(cmp.status).toBe('breaking')
    expect(cmp.mismatches[0].kind).toBe('method-mismatch')
    expect(cmp.generatedTests).toHaveLength(1)
  })
})

describe('connected/routes and connected/commands', () => {
  const router = createMockRouter()
  registerConnectedRoutes(router)

  test('routes enforce auth, Free plan gate on mutations, validation, and analyze actions', async () => {
    mockSession.mockReturnValueOnce(null)
    expect((await router.call('/connected/workspaces', {action: 'list'})).statusCode).toBe(401)

    mockAccount.mockResolvedValueOnce({plan: 'free', installation_status: 'connected', github_installation_id: 55})
    expect((await router.call('/connected/workspaces', {action: 'create', name: 'ws'})).statusCode).toBe(403)

    expect((await router.call('/connected/workspaces', {action: 'delete', workspaceId: 'bad'})).statusCode).toBe(400)
    expect((await router.call('/connected/workspaces', {action: 'connect-repo', workspaceId: 'bad', repo: 'alice/api', repositoryId: 101})).statusCode).toBe(400)
    expect((await router.call('/connected/workspaces', {action: 'approve-repo', workspaceId: 'bad', repositoryId: 101})).statusCode).toBe(400)
    expect((await router.call('/connected/workspaces', {action: 'add-schema', workspaceId: 'bad', label: 'db'})).statusCode).toBe(400)
    expect((await router.call('/connected/workspaces', {action: 'disconnect-schema', schemaId: 'bad'})).statusCode).toBe(400)
    expect((await router.call('/connected/workspaces', {action: 'bogus'})).statusCode).toBe(400)

    // Oversized schema metadata snapshot rejected
    await expect(addSchemaSource({
      workspaceId: UUID_1, githubId: 7, installationId: 10, provider: 'supabase', label: 'huge',
      metadataSnapshot: {blob: 'a'.repeat(70_000)}
    })).rejects.toThrow(/64 KB/)

    // Unexpected DB error is scrubbed to 500
    mockDb.mockRejectedValueOnce(new Error('postgres internal error detail'))
    const errRes = await router.call('/connected/workspaces', {action: 'list'})
    expect(errRes.statusCode).toBe(500)
    expect(JSON.stringify(errRes.payload)).not.toMatch(/postgres internal/)

    const dbRes = await router.call('/connected/analyze', {
      action: 'db-review', repo: 'alice/api', repositoryId: 101,
      migrations: [{filePath: '001.sql', sql: 'CREATE TABLE t (id int);'}]
    })
    expect(dbRes.statusCode).toBe(200)
    expect(dbRes.payload.result.tablesCreated).toEqual(['t'])

    const rr = await router.call('/connected/analyze', {
      action: 'release-readiness', repo: 'alice/api', repositoryId: 101, environment: 'staging', evidence: {buildPassed: false}
    })
    expect(rr.statusCode).toBe(200)
    expect(rr.payload.report.status).toBe('blocked')

    expect((await router.call('/connected/analyze', {action: 'nope', repo: 'alice/api', repositoryId: 101})).statusCode).toBe(400)
  })

  test('handleConnectedCommand blocks read-only users and handles readiness --release, impact, contracts', async () => {
    const createComment = jest.fn().mockResolvedValue({data: {id: 1}})
    const makeCtx = () => ({
      payload: {
        repository: {id: 101, full_name: 'alice/api', owner: {id: 7}},
        issue: {number: 3},
        comment: {id: 10, user: {login: 'alice', id: 7}}
      },
      repo: () => ({owner: 'alice', repo: 'api'}),
      octokit: {issues: {createComment}}
    })

    mockWrite.mockResolvedValueOnce(false)
    await handleConnectedCommand(makeCtx(), {isPrixCommand: true, command: 'contracts', args: [], rawCommand: '!prix contracts'})
    expect(createComment).toHaveBeenCalledWith(expect.objectContaining({body: expect.stringMatching(/Write, maintain, or admin/)}))

    await handleConnectedCommand(makeCtx(), {isPrixCommand: true, command: 'readiness', args: ['--release', '--prod'], rawCommand: '!prix readiness --release --prod'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/PRIX Release Readiness.*production/)}))

    await handleConnectedCommand(makeCtx(), {isPrixCommand: true, command: 'impact', args: ['--cross-repo', 'billing'], rawCommand: '!prix impact --cross-repo billing'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/PRIX Impact Analysis/)}))

    await handleConnectedCommand(makeCtx(), {isPrixCommand: true, command: 'contracts', args: [], rawCommand: '!prix contracts'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/PRIX Contract Check/)}))

    // Linked consumer + private consumer redaction on public PR
    const prevImpl = mockDb.getMockImplementation()
    mockDb.mockImplementation(async (sql: string, ...rest: any[]) => {
      if (typeof sql === 'string' && sql.includes('wr2.role')) {
        return {
          rows: [
            {current_role: 'producer', repo_full_name: 'alice/web', repository_id: 202, is_private: false, installation_id: 55, role: 'consumer'},
            {current_role: 'producer', repo_full_name: 'alice/secret-ops', repository_id: 303, is_private: true, installation_id: 55, role: 'shared'}
          ]
        }
      }
      return prevImpl ? prevImpl(sql, ...rest) : {rows: []}
    })
    await handleConnectedCommand(makeCtx(), {isPrixCommand: true, command: 'contracts', args: [], rawCommand: '!prix contracts'})
    mockDb.mockImplementation(prevImpl || (async () => ({rows: []})))
    const contractBody = createComment.mock.calls.at(-1)[0].body
    expect(contractBody).toContain('Linked consumers:** 2')
    expect(contractBody).toContain('alice/web')
    expect(contractBody).not.toContain('alice/secret-ops')
    expect(contractBody).toContain('Privacy notice')
  })

  test('extracts real PR diff targets and consumer calls, avoids role inversion & private 0-route FPs, and uses PR head SHA', async () => {
    const targets = extractImpactTargetsFromPrFiles([
      {
        filename: 'src/routes/catalog.ts',
        patch: '@@ -1,2 +1,4 @@\n-app.get("/api/products", list)\n+app.get("/api/catalog/products", listCatalog)\n+CREATE TABLE catalog_items (id uuid);'
      }
    ])
    expect(targets).toEqual(expect.arrayContaining(['catalog', 'products', 'catalog_items']))

    const calls = extractConsumerCallsFromPatches([
      {
        filename: 'src/client.js',
        patch: "@@ -1,2 +1,3 @@\n+await axios.post('/orders/123/void', {})\n+await api.put(`/orders/${id}/refund`, {})"
      }
    ], 'alice/R2')
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['POST /orders/123/void', 'PUT /orders/:param/refund'])

    // Consumer role (R2) checks linked producer without flipping into producer
    const createComment = jest.fn().mockResolvedValue({data: {id: 1}})
    const prHeadSha = 'c'.repeat(40)
    mockDb.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('wr2.role')) {
        return {rows: [{current_role: 'consumer', repo_full_name: 'alice/gng', repository_id: 202, is_private: false, installation_id: 55, role: 'producer'}]}
      }
      if (typeof sql === 'string' && sql.includes('FROM public.repo_index_entries')) {
        return {
          rows: [{
            file_path: 'src/api.js', blob_sha: 'b', language: 'javascript', byte_size: 100,
            imports: [], exports: [], symbols: [], calls: [],
            routes: [{method: 'POST', path: '/orders/:id/cancel', line: 10}],
            db_refs: [], test_refs: [], dependencies: [], complexity: 1, line_count: 20
          }]
        }
      }
      return {rows: []}
    })
    await handleConnectedCommand({
      payload: {
        repository: {id: 101, full_name: 'alice/R2', owner: {id: 7}},
        issue: {number: 6, pull_request: {}},
        comment: {id: 12, user: {login: 'alice', id: 7}}
      },
      repo: () => ({owner: 'alice', repo: 'R2'}),
      octokit: {
        issues: {createComment},
        pulls: {
          get: jest.fn().mockResolvedValue({data: {head: {sha: prHeadSha}}}),
          listFiles: jest.fn().mockResolvedValue({
            data: [{filename: 'src/client.js', patch: "@@ -1,1 +1,2 @@\n+await api.post('/orders/123/void', {})"}]
          })
        }
      }
    }, {isPrixCommand: true, command: 'contracts', args: [], rawCommand: '!prix contracts'})
    const r2Body = createComment.mock.calls.at(-1)[0].body
    expect(r2Body).toContain(prHeadSha.slice(0, 8))
    expect(r2Body).toContain('**Role:** `consumer`')
    expect(r2Body).toContain('`breaking`')
    expect(r2Body).toContain('POST /orders/123/void')

    // Shared 0-route repo (private) never impersonates a producer
    mockDb.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('wr2.role')) {
        return {rows: [{current_role: 'shared', repo_full_name: 'alice/R2', repository_id: 202, is_private: false, installation_id: 55, role: 'consumer'}]}
      }
      if (typeof sql === 'string' && sql.includes('FROM public.repo_index_entries')) {
        return {
          rows: [{
            file_path: 'src/tolerance.js', blob_sha: 'b', language: 'javascript', byte_size: 50,
            imports: [], exports: ['tolerance'], symbols: [], calls: [],
            routes: [], db_refs: [], test_refs: [], dependencies: [], complexity: 1, line_count: 10
          }]
        }
      }
      return {rows: []}
    })
    await handleConnectedCommand({
      payload: {
        repository: {id: 101, full_name: 'alice/private', owner: {id: 7}},
        issue: {number: 2, pull_request: {}},
        comment: {id: 13, user: {login: 'alice', id: 7}}
      },
      repo: () => ({owner: 'alice', repo: 'private'}),
      octokit: {
        issues: {createComment},
        pulls: {
          get: jest.fn().mockResolvedValue({data: {head: {sha: prHeadSha}}}),
          listFiles: jest.fn().mockResolvedValue({data: []})
        }
      }
    }, {isPrixCommand: true, command: 'contracts', args: [], rawCommand: '!prix contracts'})
    const privBody = createComment.mock.calls.at(-1)[0].body
    expect(privBody).toContain('shared-no-routes')
    expect(privBody).toContain('0 HTTP routes')
    expect(privBody).not.toContain('BREAKING')
    mockDb.mockResolvedValue({rows: [], rowCount: 0})
  })
})
