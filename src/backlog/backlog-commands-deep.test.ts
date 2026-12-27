jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

jest.mock('../supabase', () => ({
  db: {query: jest.fn()}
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

import {authorizeUserRepo, IntelligenceAuthError, verifyCollaboratorWriteAccess} from '../intelligence/auth'
import {db} from '../supabase'
import type {IndexedFileEntry} from '../intelligence/indexer'
import {buildBacklogReport, handleBacklogCommand} from './commands'

const mockDb = db.query as jest.Mock
const mockAuth = authorizeUserRepo as jest.Mock
const mockWrite = verifyCollaboratorWriteAccess as jest.Mock

const SHA_A = 'a'.repeat(40)

const ALL_14 = [
  'refactor', 'optimize', 'split', 'rebase', 'migrate', 'issue', 'release',
  'explain', 'benchmark', 'coverage', 'reproduce', 'clean', 'onboarding', 'checklist'
]

const sampleEntries: IndexedFileEntry[] = [
  {
    filePath: 'package.json', blobSha: 'p1', language: 'json', byteSize: 100,
    imports: [], exports: [], symbols: [], calls: [], routes: [], dbRefs: [], testRefs: [], dependencies: ['express'], complexity: 1, lineCount: 10
  },
  {
    filePath: 'requirements.txt', blobSha: 'r1', language: 'requirements', byteSize: 80,
    imports: [], exports: [], symbols: [], calls: [], routes: [], dbRefs: [], testRefs: [], dependencies: ['fastapi'], complexity: 1, lineCount: 5
  },
  {
    filePath: 'src/billing.ts', blobSha: 'b1', language: 'typescript', byteSize: 900,
    imports: ['./db'], exports: ['chargeCustomer'], symbols: [], calls: [],
    routes: [{method: 'POST', path: '/api/billing', line: 10}],
    dbRefs: [
      {table: 'orders', operation: 'select', line: 1},
      {table: 'orders', operation: 'insert', line: 2},
      {table: 'payments', operation: 'update', line: 3}
    ],
    testRefs: [], dependencies: [], complexity: 42, lineCount: 220
  },
  {
    filePath: 'src/helpers.ts', blobSha: 'h1', language: 'typescript', byteSize: 200,
    imports: [], exports: ['formatAmount'], symbols: [], calls: [], routes: [], dbRefs: [], testRefs: [], dependencies: [], complexity: 5, lineCount: 30
  },
  {
    filePath: 'src/App.tsx', blobSha: 'u1', language: 'tsx', byteSize: 300,
    imports: [], exports: ['App'], symbols: [], calls: [], routes: [], dbRefs: [], testRefs: [], dependencies: [], complexity: 6, lineCount: 40
  },
  {
    filePath: 'supabase/migrations/001.sql', blobSha: 's1', language: 'sql', byteSize: 150,
    imports: [], exports: [], symbols: [], calls: [], routes: [], dbRefs: [{table: 'orders', operation: 'ddl', line: 1}], testRefs: [], dependencies: [], complexity: 1, lineCount: 10
  },
  {
    filePath: 'src/billing.test.ts', blobSha: 't1', language: 'typescript', byteSize: 200,
    imports: ['./billing'], exports: [], symbols: [], calls: [], routes: [], dbRefs: [], testRefs: ['./billing'], dependencies: [], complexity: 2, lineCount: 25
  }
]

beforeEach(() => {
  jest.clearAllMocks()
  mockDb.mockResolvedValue({rows: []})
  mockAuth.mockResolvedValue({
    githubId: 7, installationId: 55, repositoryId: 101, repoFullName: 'alice/app',
    owner: 'alice', repo: 'app', commitSha: SHA_A, isPrivate: false,
    api: {git: {getTree: jest.fn().mockResolvedValue({data: {truncated: false, tree: []}})}},
    config: {ignore: []}
  })
  mockWrite.mockResolvedValue(true)
})

describe('backlog/commands deep coverage', () => {
  test('buildBacklogReport produces rich evidence-backed reports for all 14 roadmap commands', () => {
    for (const cmd of ALL_14) {
      const report = buildBacklogReport(cmd, ['billing'], 'alice/app', SHA_A, sampleEntries)
      expect(report.command).toBe(cmd)
      expect(report.title).toContain(SHA_A.slice(0, 8))
      expect(report.guardrails.length).toBeGreaterThan(0)
      expect(report.items.length).toBeGreaterThan(0)
    }

    // Specific invariants
    expect(buildBacklogReport('refactor', [], 'alice/app', SHA_A, sampleEntries).items[0]).toContain('src/billing.ts')
    expect(buildBacklogReport('optimize', [], 'alice/app', SHA_A, sampleEntries).items[0]).toContain('3 DB refs')
    expect(buildBacklogReport('optimize', [], 'alice/app', SHA_A, []).status).toBe('incomplete')
    expect(buildBacklogReport('explain', ['chargeCustomer'], 'alice/app', SHA_A, sampleEntries).summary).toContain('src/billing.ts')
    expect(buildBacklogReport('explain', ['nonexistent'], 'alice/app', SHA_A, sampleEntries).status).toBe('incomplete')
    expect(buildBacklogReport('clean', [], 'alice/app', SHA_A, sampleEntries).items.some(i => i.includes('src/helpers.ts'))).toBe(true)
    expect(buildBacklogReport('onboarding', [], 'alice/app', SHA_A, sampleEntries).items).toEqual(
      expect.arrayContaining([
        expect.stringContaining('npm ci'),
        expect.stringContaining('pip install')
      ])
    )
    expect(buildBacklogReport('checklist', [], 'alice/app', SHA_A, sampleEntries).items.length).toBe(4)
  })

  test('handleBacklogCommand enforces write access and surfaces auth/unexpected errors cleanly', async () => {
    const createComment = jest.fn().mockResolvedValue({data: {id: 1}})
    const makeCtx = () => ({
      payload: {
        repository: {id: 101, full_name: 'alice/app', owner: {id: 7}},
        issue: {number: 2},
        comment: {id: 11, user: {login: 'alice', id: 7}}
      },
      repo: () => ({owner: 'alice', repo: 'app'}),
      octokit: {issues: {createComment}}
    })

    // Happy path
    await handleBacklogCommand(makeCtx(), {isPrixCommand: true, command: 'refactor', args: ['src/a.ts'], rawCommand: '!prix refactor src/a.ts'})
    expect(createComment).toHaveBeenCalledWith(expect.objectContaining({body: expect.stringMatching(/Refactor Candidates/)}))

    // Read-only user blocked
    mockWrite.mockResolvedValueOnce(false)
    await handleBacklogCommand(makeCtx(), {isPrixCommand: true, command: 'release', args: [], rawCommand: '!prix release'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/Write, maintain, or admin/)}))

    // Auth error surfaced
    mockAuth.mockRejectedValueOnce(new IntelligenceAuthError('Plan upgrade needed', 403))
    await handleBacklogCommand(makeCtx(), {isPrixCommand: true, command: 'benchmark', args: [], rawCommand: '!prix benchmark'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: 'Plan upgrade needed'}))

    // Generic error handled gracefully
    mockAuth.mockRejectedValueOnce(new Error('boom'))
    await handleBacklogCommand(makeCtx(), {isPrixCommand: true, command: 'clean', args: [], rawCommand: '!prix clean'})
    expect(createComment).toHaveBeenLastCalledWith(expect.objectContaining({body: expect.stringMatching(/could not complete/i)}))
  })
})
