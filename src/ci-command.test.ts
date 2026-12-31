import {handleCiCommand} from './ci-command'
import {diagnose, explain} from './ci-diagnostics'
import {parsePrixCommand} from './command-parser'
import {canAccessSelectedRepo} from './eligibility'
jest.mock('./eligibility', () => ({canAccessSelectedRepo: jest.fn()}))
const allowed = jest.mocked(canAccessSelectedRepo)
const original = process.env.APP_ID
const pr = {state: 'open', head: {sha: 'head'}, base: {sha: 'base'}}
const user = {login: 'writer', id: 123}
const failure = {
  workflow_id: 12,
  id: 34,
  conclusion: 'failure',
  status: 'completed',
  head_sha: 'head'
}
const job = {id: 56, head_sha: 'head', run_id: 34, conclusion: 'failure'}
const compiler =
  '2026-12-26T12:00:00Z src/x.ts(17,2): error TS2322: PRIVATE_VALUE @everyone'
function fixture() {
  const comments: any[] = []
  const issues = {
    listComments: jest.fn(async () => ({data: comments, headers: {}})),
    createComment: jest.fn(async ({body}) => {
      comments.push({
        id: 77,
        body,
        user: {type: 'Bot'},
        performed_via_github_app: {id: 42}
      })
    }),
    updateComment: jest.fn()
  }
  const runs = [failure]
  const jobs = [job]
  const request = jest.fn(async (path: string, opts: any) => {
    if (path.endsWith('/logs'))
      return {
        status: 302,
        headers: {location: 'https://storage.example/log?token=PRIVATE_VALUE'}
      }
    if (path.endsWith('/jobs')) return {data: {jobs, total_count: jobs.length}}
    return {
      data: {
        workflow_runs:
          opts.head_sha === 'head' ? runs : [{...failure, head_sha: 'base'}],
        total_count: 1
      }
    }
  })
  const get = jest.fn().mockResolvedValue({data: pr})
  const permission = jest
    .fn()
    .mockResolvedValue({data: {permission: 'write', user}})
  const ctx: any = {
    repo: () => ({owner: 'a', repo: 'b'}),
    payload: {
      installation: {id: 1},
      issue: {number: 1, pull_request: {}},
      comment: {id: 111, user},
      repository: {id: 2, full_name: 'a/b'}
    },
    octokit: {
      git: {getTree: jest.fn().mockResolvedValue({data: {tree: []}})},
      issues,
      request,
      repos: {getCollaboratorPermissionLevel: permission},
      pulls: {get, listFiles: async () => ({data: [{filename: 'src/x.ts'}]})}
    }
  }
  return {
    ctx,
    issues,
    comments,
    runs,
    jobs,
    request,
    get,
    permission,
    run: (args: string[] = []) => handleCiCommand(ctx, args)
  }
}
beforeEach(() => {
  process.env.APP_ID = '42'
  allowed.mockReset().mockResolvedValue(true)
  jest
    .spyOn(global, 'fetch')
    .mockImplementation(async () => new Response(compiler))
})
afterEach(() => {
  jest.restoreAllMocks()
  if (original === undefined) delete process.env.APP_ID
  else process.env.APP_ID = original
})
test('base config disables Actions before inspecting runs', async () => {
  const f = fixture()
  f.ctx.octokit.git.getTree.mockResolvedValue({
    data: {tree: [{path: '.prix.yml', mode: '100644', sha: 'cfg'}]}
  })
  f.ctx.octokit.git.getBlob = async () => ({
    data: {
      encoding: 'base64',
      content: Buffer.from('features: {ci_analysis: false}').toString('base64')
    }
  })
  await f.run()
  expect(f.ctx.octokit.git.getTree).toHaveBeenCalledWith(
    expect.objectContaining({tree_sha: 'base'})
  )
  expect(f.request).not.toHaveBeenCalled()
  expect(f.comments[0].body).toContain('disabled')
})
test.each(['!prix ci', 'prix ci', '/PRIX CI'])('%s parses', cmd => {
  expect(parsePrixCommand(cmd + ' --explain')).toMatchObject({
    command: 'ci',
    args: ['--explain']
  })
})
test.each([
  ['FAIL src/x.test.ts', 'Jest'],
  ['npm error code ERESOLVE', 'Dependency'],
  ['503 Service Unavailable', 'Infrastructure'],
  ['Bad credentials', 'Credentials'],
  ['Error: process exited with code 1', 'Unknown'],
  ['ESLint: invalid configuration', 'ESLint']
])('recognizes %s', (log, kind) =>
  expect(diagnose(log, new Set()).kind).toBe(kind)
)
test('limits paths to confirmed PR files and strips ANSI', () => {
  expect(
    diagnose('/runner/src/x.ts\r\n  12:3  error  lint', new Set(['src/x.ts']))
  ).toEqual({file: 'src/x.ts', line: 12, kind: 'ESLint'})
  expect(
    diagnose('\x1b[31mFAIL src/x.test.ts\x1b[0m', new Set(['src/x.test.ts']))
  ).toMatchObject({kind: 'Jest', file: 'src/x.test.ts'})
  expect(explain(diagnose(compiler, new Set()), true)).not.toMatch(
    /src|PRIVATE_VALUE|everyone/
  )
})
test('groups jobs, links exact revisions, explains and never echoes secrets', async () => {
  const f = fixture()
  f.jobs.push({...job, id: 57}, {...job, id: 58, head_sha: 'other'})
  await f.run(['--explain'])
  const body = f.comments[0].body
  expect(body.match(/TS2322/g)).toHaveLength(1)
  for (const part of [
    'src/x.ts:17',
    'incompatible',
    'also failed on base',
    '/commit/head',
    '/runs/34/job/56',
    '/runs/34/job/57'
  ])
    expect(body).toContain(part)
  expect(body).not.toMatch(/PRIVATE_VALUE|everyone|58|flaky/)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(jest.mocked(fetch).mock.calls[0][1]?.headers).toBeUndefined()
})
test('serializes retries and refreshes only own report', async () => {
  const f = fixture()
  f.comments.push({
    user: {type: 'Bot'},
    performed_via_github_app: {id: 55},
    body: '<!-- prix-ci:v1 -->',
    id: 1
  })
  await Promise.all([f.run(), f.run()])
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(f.issues.createComment).toHaveBeenCalledTimes(1)
  f.ctx.payload.comment.id++
  f.runs[0] = {...failure, conclusion: 'success'}
  f.ctx.octokit.reactions = {
    createForIssueComment: jest.fn().mockResolvedValue({})
  }
  await f.run()
  expect(f.issues.updateComment).toHaveBeenCalledWith(
    expect.objectContaining({
      comment_id: 77,
      body: expect.stringMatching(/No failed runs[\s\S]*_Updated in-place \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\._/)
    })
  )
  expect(f.ctx.octokit.reactions.createForIssueComment).toHaveBeenCalledWith(
    expect.objectContaining({
      comment_id: f.ctx.payload.comment.id,
      content: 'eyes'
    })
  )
})
test.each(['read', 'revoked', 'closed', 'issue', 'fix', 'wrong user'])(
  'blocks %s before Actions',
  async mode => {
    const f = fixture()
    if (mode === 'read')
      f.permission.mockResolvedValue({data: {permission: 'read', user}})
    if (mode === 'wrong user')
      f.permission.mockResolvedValue({
        data: {permission: 'admin', user: {id: 1111}}
      })
    if (mode === 'revoked') allowed.mockResolvedValue(false)
    if (mode === 'closed')
      f.get.mockResolvedValue({data: {...pr, state: 'closed'}})
    if (mode === 'issue') delete f.ctx.payload.issue.pull_request
    await f.run(mode === 'fix' ? ['--fix'] : [])
    expect(f.request).not.toHaveBeenCalled()
    expect(f.comments).toHaveLength(1)
  }
)
test.each(['base', 'head', 'access'])(
  'withholds stale report after %s changes',
  async field => {
    const f = fixture()
    if (field === 'access')
      allowed.mockResolvedValueOnce(true).mockResolvedValue(false)
    else
      f.get
        .mockResolvedValueOnce({data: pr})
        .mockResolvedValue({data: {...pr, [field]: {sha: 'next'}}})
    await f.run()
    expect(f.comments).toHaveLength(0)
  }
)
test('ignores unrelated commits and distinguishes cancellation from pending checks', async () => {
  const f = fixture()
  f.runs[0] = {...failure, head_sha: 'other'}
  f.runs.push(
    {...failure, conclusion: 'cancelled'},
    {...failure, status: 'queued', conclusion: ''}
  )
  await f.run()
  expect(f.comments[0].body).toMatch(/cancelled.*unfinished/)
  expect(fetch).not.toHaveBeenCalled()
})
test('handles unavailable logs without leaking provider details', async () => {
  const f = fixture()
  jest.mocked(fetch).mockRejectedValueOnce(Error('PRIVATE_VALUE'))
  await f.run()
  expect(f.comments[0].body).toContain('Job log unavailable')
  expect(f.comments[0].body).not.toContain('PRIVATE_VALUE')
})
test('bounds log and job processing', async () => {
  const f = fixture()
  jest
    .mocked(fetch)
    .mockImplementation(
      async () => new Response(' '.repeat(1048576) + compiler)
    )
  f.jobs.push(...Array.from({length: 10}, (_, id) => ({...job, id})))
  await f.run()
  expect(fetch).toHaveBeenCalledTimes(8)
  expect(f.comments[0].body).toContain('Partial report')
  expect(f.comments[0].body).not.toContain('TS2322')
})
test('surfaces confirmed TS error after unconfirmed Jest FAIL without leaking raw logs', () => {
  const log = [
    '2026-12-28T16:00:03Z FAIL src/orders.test.ts',
    '2026-12-28T16:00:03Z   ● calculateTotal applies discount',
    '2026-12-28T16:00:04Z src/orders.ts(18,5): error TS2322: PRIVATE_VALUE',
    '2026-12-28T16:00:04Z ##[error]Process completed with exit code 1.'
  ].join('\n')
  const d = diagnose(log, new Set(['src/orders.ts']))
  expect(d).toEqual({
    kind: 'TypeScript',
    code: 'TS2322',
    file: 'src/orders.ts',
    line: 18,
    related: {kind: 'Jest'}
  })
  const msg = explain(d, true)
  expect(msg).toContain('TS2322')
  expect(msg).toContain('src/orders.ts:18')
  expect(msg).toContain('test suite failure')
  expect(msg).not.toMatch(/PRIVATE_VALUE|orders\.test\.ts/)
})
test('attaches confirmed PR file stack frame to pure Jest failure', () => {
  const log = [
    'FAIL src/orders.test.ts',
    '  ● calculateTotal applies discount',
    '      at Object.<anonymous> (src/orders.ts:12:34)'
  ].join('\n')
  expect(diagnose(log, new Set(['src/orders.ts']))).toEqual({
    kind: 'Jest',
    file: 'src/orders.ts',
    line: 12
  })
})

test('recognizes multi-language CI failures with confirmed paths and never leaks secrets', () => {
  const rustLog = [
    'error[E0308]: mismatched types PRIVATE_VALUE',
    ' --> src/lib.rs:42:5'
  ].join('\n')
  const rustDiag = diagnose(rustLog, new Set(['src/lib.rs']))
  expect(rustDiag).toEqual({kind: 'Rust', code: 'E0308', file: 'src/lib.rs', line: 42})
  expect(explain(rustDiag, true)).toContain('E0308')
  expect(explain(rustDiag, true)).toContain('src/lib.rs:42')
  expect(explain(rustDiag, true)).not.toContain('PRIVATE_VALUE')

  const csLog = 'src/Order.cs(19,7): error CS0029: SECRET_TOKEN cannot convert'
  expect(diagnose(csLog, new Set(['src/Order.cs']))).toEqual({
    kind: 'Dotnet',
    code: 'CS0029',
    file: 'src/Order.cs',
    line: 19
  })

  const ruffLog = 'app/main.py:12:1: F401 `secret_mod` imported but unused'
  expect(diagnose(ruffLog, new Set(['app/main.py']))).toEqual({
    kind: 'Ruff',
    code: 'F401',
    file: 'app/main.py',
    line: 12
  })

  const mypyLog = 'app/main.py:8: error: SECRET_DETAIL [arg-type]'
  const mypyDiag = diagnose(mypyLog, new Set(['app/main.py']))
  expect(mypyDiag).toEqual({kind: 'Mypy', rule: 'arg-type', file: 'app/main.py', line: 8})
  expect(explain(mypyDiag, true)).not.toContain('SECRET_DETAIL')

  const pytestLog = [
    'FAILED tests/test_orders.py::test_refund - SECRET_PAYLOAD',
    'E   AssertionError: expected 1 got 2 SECRET_PAYLOAD'
  ].join('\n')
  const pyDiag = diagnose(pytestLog, new Set(['tests/test_orders.py']))
  expect(pyDiag).toEqual({kind: 'Pytest', file: 'tests/test_orders.py', errorType: 'AssertionError'})
  expect(explain(pyDiag, true)).toContain('AssertionError')
  expect(explain(pyDiag, true)).not.toContain('SECRET_PAYLOAD')

  const goLog = '--- FAIL: TestRefund (0.01s)\n    refund_test.go:27: SECRET_VALUE'
  expect(diagnose(goLog, new Set(['refund_test.go']))).toEqual({
    kind: 'Go',
    file: 'refund_test.go',
    line: 27
  })
})
