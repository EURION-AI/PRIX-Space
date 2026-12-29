import {parsePrixCommand} from './command-parser'
import {
  applyHunkResolutions,
  chooseTargetMode,
  claimMergeResolution,
  dedupeCommonJsModuleExports,
  finalizeMergeResolution,
  formatResolutionSummary,
  getLockfileRegenHint,
  hasConflictMarkers,
  isBinaryBuffer,
  isLockfile,
  isSensitivePath,
  parseConflictHunks
} from './merge-resolver'
import {incrementConsumption} from './eligibility'
import {db} from './supabase'

jest.mock('./supabase', () => ({
  db: {
    query: jest.fn(),
    getPool: jest.fn()
  }
}))

test('late failures cannot overwrite a completed resolution', async () => {
  await finalizeMergeResolution('fixture', {
    status: 'failed', targetMode: 'head_branch', targetBranch: 'feature', files: []
  })
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining("WHERE id = $1 AND status = 'running'"), expect.any(Array))
})

describe('!prix merge command parser', () => {
  it('parses !prix merge and --new-pr flag', () => {
    expect(parsePrixCommand('!prix merge')).toEqual({
      isPrixCommand: true,
      command: 'merge',
      args: [],
      rawCommand: '!prix merge'
    })
    expect(parsePrixCommand('/prix merge --new-pr')).toEqual({
      isPrixCommand: true,
      command: 'merge',
      args: ['--new-pr'],
      rawCommand: '/prix merge --new-pr'
    })
    expect(parsePrixCommand('prix merge')).toEqual({
      isPrixCommand: true,
      command: 'merge',
      args: [],
      rawCommand: 'prix merge'
    })
  })
})

describe('merge conflict hunk parsing & patching', () => {
  it('parses 2-way conflict hunks and preserves surrounding code', () => {
    const content = [
      'const a = 1',
      '<<<<<<< HEAD',
      'const b = 2',
      '=======',
      'const b = 3',
      '>>>>>>> main',
      'export {a, b}'
    ].join('\n')

    const {hunks, eol} = parseConflictHunks(content)
    expect(eol).toBe('\n')
    expect(hunks).toHaveLength(1)
    expect(hunks[0].ours).toBe('const b = 2')
    expect(hunks[0].ancestor).toBeNull()
    expect(hunks[0].theirs).toBe('const b = 3')
    expect(hunks[0].contextBefore).toBe('const a = 1')
    expect(hunks[0].contextAfter).toBe('export {a, b}')

    const patched = applyHunkResolutions(
      content,
      hunks,
      [
        {
          resolvedContent: 'const b = 2 + 3',
          strategy: 'combine',
          confidence: 'high',
          summary: 'Combined both values'
        }
      ],
      eol
    )
    expect(patched).toBe(['const a = 1', 'const b = 2 + 3', 'export {a, b}'].join('\n'))
    expect(hasConflictMarkers(patched)).toBe(false)
  })

  it('parses diff3 conflict hunks with ancestor and multiple hunks', () => {
    const content = [
      'header',
      '<<<<<<< HEAD',
      'ours1',
      '||||||| base',
      'orig1',
      '=======',
      'theirs1',
      '>>>>>>> main',
      'middle',
      '<<<<<<< HEAD',
      'ours2',
      '||||||| base',
      'orig2',
      '=======',
      'theirs2',
      '>>>>>>> main',
      'footer'
    ].join('\n')

    const {hunks, eol} = parseConflictHunks(content)
    expect(hunks).toHaveLength(2)
    expect(hunks[0].ancestor).toBe('orig1')
    expect(hunks[1].ancestor).toBe('orig2')

    const patched = applyHunkResolutions(
      content,
      hunks,
      [
        {resolvedContent: 'merged1', strategy: 'combine', confidence: 'high', summary: 'First'},
        {resolvedContent: 'merged2', strategy: 'keep_ours', confidence: 'medium', summary: 'Second'}
      ],
      eol
    )
    expect(patched).toBe(['header', 'merged1', 'middle', 'merged2', 'footer'].join('\n'))
  })

  it('preserves CRLF line endings', () => {
    const content = ['a', '<<<<<<< HEAD', 'b1', '=======', 'b2', '>>>>>>> main', 'c'].join('\r\n')
    const {hunks, eol} = parseConflictHunks(content)
    expect(eol).toBe('\r\n')
    const patched = applyHunkResolutions(
      content,
      hunks,
      [{resolvedContent: 'b1\nb2', strategy: 'combine', confidence: 'high', summary: 'Keep both'}],
      eol
    )
    expect(patched).toBe(['a', 'b1', 'b2', 'c'].join('\r\n'))
  })

  it('rejects nested and unterminated conflict markers', () => {
    const nested = ['<<<<<<< HEAD', '<<<<<<< HEAD', 'x', '=======', 'y', '>>>>>>> main'].join('\n')
    expect(() => parseConflictHunks(nested)).toThrow(/Nested conflict marker/)

    const unterminated = ['<<<<<<< HEAD', 'x', '=======', 'y'].join('\n')
    expect(() => parseConflictHunks(unterminated)).toThrow(/Unterminated conflict marker/)
  })

  it('refuses output that still contains conflict markers', () => {
    const content = ['<<<<<<< HEAD', 'a', '=======', 'b', '>>>>>>> main'].join('\n')
    const {hunks, eol} = parseConflictHunks(content)
    expect(() =>
      applyHunkResolutions(
        content,
        hunks,
        [
          {
            resolvedContent: '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main',
            strategy: 'combine',
            confidence: 'low',
            summary: 'bad'
          }
        ],
        eol
      )
    ).toThrow(/still contains conflict markers/)
  })
})

describe('merge guard helpers', () => {
  it('detects lockfiles and provides regeneration hints', () => {
    expect(isLockfile('package-lock.json')).toBe(true)
    expect(getLockfileRegenHint('apps/web/pnpm-lock.yaml')).toBe('pnpm install')
    expect(isLockfile('src/index.ts')).toBe(false)
    expect(getLockfileRegenHint('src/index.ts')).toBeNull()
  })

  it('detects binary buffers', () => {
    expect(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBe(true)
    expect(isBinaryBuffer(Buffer.from('hello world\n', 'utf8'))).toBe(false)
  })

  it('deduplicates and merges repeated CommonJS module.exports blocks', () => {
    const dup = [
      'function a() {}',
      'module.exports = {',
      '  a,',
      '  clampMinor,',
      '  isValidMinor',
      '};',
      '',
      'function clampMinor(n) { return n; }',
      'function isValidMinor(n) { return n >= 0; }',
      'module.exports = {',
      '  a,',
      '  clampMinor,',
      '  isValidMinor,',
      '};'
    ].join('\n')
    const out = dedupeCommonJsModuleExports(dup)
    expect(out.match(/^module\.exports\s*=/gm)).toHaveLength(1)
    expect(out).toContain('clampMinor,')
    expect(out).toContain('isValidMinor,')
    expect(out.indexOf('module.exports')).toBeGreaterThan(out.indexOf('function isValidMinor'))
  })

  it('flags sensitive paths', () => {
    expect(isSensitivePath('src/routes/billing.ts')).toBe(true)
    expect(isSensitivePath('src/auth/session.ts')).toBe(true)
    expect(isSensitivePath('supabase/migrations/008_merge_resolutions.sql')).toBe(true)
    expect(isSensitivePath('.github/workflows/ci.yml')).toBe(true)
    expect(isSensitivePath('src/utils/format.ts')).toBe(false)
  })

  it('selects helper PR for same-repo and base PR for forks or --new-pr', () => {
    expect(
      chooseTargetMode({isFork: false, forceNewPr: false, headRef: 'feat/x', baseRef: 'main'})
    ).toEqual({targetMode: 'head_branch', targetBranch: 'feat/x'})

    expect(
      chooseTargetMode({isFork: false, forceNewPr: true, headRef: 'feat/x', baseRef: 'main'})
    ).toEqual({targetMode: 'new_base_pr', targetBranch: 'main'})

    expect(
      chooseTargetMode({isFork: true, forceNewPr: false, headRef: 'feat/x', baseRef: 'main'})
    ).toEqual({targetMode: 'new_base_pr', targetBranch: 'main'})
  })

  it('formats completed summary with warning on sensitive/low-confidence files', () => {
    const body = formatResolutionSummary(
      {
        status: 'completed',
        targetMode: 'head_branch',
        targetBranch: 'feat/auth',
        resolutionBranch: 'prix/resolve-pr-42-abc1234-def56',
        resolutionPrNumber: 43,
        resolutionPrUrl: 'https://github.com/org/repo/pull/43',
        files: [
          {
            file: 'src/auth/session.ts',
            hunks: 1,
            strategies: ['combine'],
            lowestConfidence: 'medium',
            notes: ['Preserved cookie check and added expiry validation'],
            sensitive: true
          }
        ]
      },
      42
    )
    expect(body).toContain('https://github.com/org/repo/pull/43')
    expect(body).toContain('[!WARNING]')
    expect(body).toContain('src/auth/session.ts')
  })

  it('formats needs_manual summary cleanly', () => {
    const body = formatResolutionSummary(
      {
        status: 'needs_manual',
        targetMode: 'head_branch',
        targetBranch: 'feat/x',
        files: [],
        blockedFiles: [{file: 'package-lock.json', reason: 'Generated lockfile'}],
        error: 'Some conflicted files cannot be safely auto-resolved.'
      },
      12
    )
    expect(body).toContain('Manual conflict resolution needed')
    expect(body).toContain('package-lock.json')
    expect(body).toContain('left untouched')
  })
})

describe('DB idempotency & quota mapping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('claims a new merge resolution after recovering stale runs', async () => {
    ;(db.query as jest.Mock)
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [{id: 'uuid-1'}]})

    const res = await claimMergeResolution({
      githubId: 123,
      repoFullName: 'org/repo',
      prNumber: 7,
      headSha: 'aaa',
      baseSha: 'bbb',
      targetMode: 'head_branch',
      targetBranch: 'feat/test'
    })

    expect(res).toEqual({claimed: true, resolutionId: 'uuid-1'})
    expect((db.query as jest.Mock).mock.calls[0][0]).toContain("SET status = 'failed'")
  })

  it('returns existing completed PR when duplicate conflict state is requested', async () => {
    ;(db.query as jest.Mock)
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'uuid-existing',
            status: 'completed',
            resolution_pr_number: 99,
            resolution_pr_url: 'https://github.com/org/repo/pull/99'
          }
        ]
      })

    const res = await claimMergeResolution({
      githubId: 123,
      repoFullName: 'org/repo',
      prNumber: 7,
      headSha: 'aaa',
      baseSha: 'bbb',
      targetMode: 'head_branch',
      targetBranch: 'feat/test'
    })

    expect(res).toEqual({
      claimed: false,
      existing: {
        id: 'uuid-existing',
        status: 'completed',
        resolutionPrNumber: 99,
        resolutionPrUrl: 'https://github.com/org/repo/pull/99'
      }
    })
  })

  it('maps merge operation consumption onto auto_prs_monthly', async () => {
    ;(db.query as jest.Mock).mockResolvedValueOnce({rows: []})
    await incrementConsumption(123, 'merge')
    const [sql] = (db.query as jest.Mock).mock.calls[0]
    expect(sql).toContain('auto_prs_monthly = auto_prs_monthly + 1')
  })
})
