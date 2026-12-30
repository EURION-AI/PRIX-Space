import {
  assess,
  classify,
  commands,
  evidence,
  renderReport,
  type Policy,
  type Evidence
} from './evidence'
import {
  externalChecks,
  riskFlags,
  overlay,
  handleVerify,
  isWorkflowPermissionError,
  formatVerificationError
} from './github'
import {createHash} from 'node:crypto'
import {parsePrixCommand} from '../command-parser'
import {parseConfig} from '../prix-config'
import {paid} from './queue'
import {db} from '../supabase'
import {createInstallationOctokit} from '../mount'
jest.mock('../supabase', () => ({db: {query: jest.fn()}}))
jest.mock('../eligibility', () => ({canAccessSelectedRepo: async () => true}))
jest.mock('../mount', () => ({createInstallationOctokit: jest.fn()}))
const digest = '1'.repeat(64)
const pass = {status: 'pass' as const, count: 2}
const fail = {status: 'fail' as const, count: 2, signature: digest}
const run = {lock: null, checks: {suite: pass}}
const good: Evidence = {
  image: digest,
  runtime: 'node 22.1.2',
  baseline: run,
  candidate: run
}
const policy: Policy = {
  runner: 'node',
  tests: [],
  focus: [],
  build: false,
  types: false,
  install: false,
  flags: [],
  required: []
}
const green = {ci: 'pass', merge: 'clean'} as const
test('readiness reuses current evidence and rejects changed CI or PR revisions', async () => {
  const repository = {id: 1, owner: {id: 4}, full_name: 'a/b'}
  const user = {id: 4, login: 'a'}
  const pr = {
    state: 'open',
    head: {sha: 'b'.repeat(40)},
    base: {repo: repository, sha: 'a'.repeat(40)},
    mergeable: true
  }
  const check = {name: 'build', conclusion: 'success'}
  const createComment = jest.fn()
  const api = {
    issues: {createComment},
    pulls: {get: async () => ({data: pr})},
    checks: {
      listForRef: async () => ({data: {total_count: 1, check_runs: [check]}})
    },
    repos: {
      getCollaboratorPermissionLevel: async () => ({
        data: {user, permission: 'write'}
      }),
      getCombinedStatusForRef: async () => ({
        data: {total_count: 0, statuses: []}
      })
    }
  }
  const job = {
    plan: 'pro',
    pr: 5,
    github_id: 4,
    actor_id: 4,
    actor: 'a',
    repository_id: 1,
    repo: 'a/b',
    installation_id: 9,
    baseline: pr.base.sha,
    candidate: pr.head.sha,
    scope: 'full',
    policy,
    result: assess(policy, 'full', good, {
      ...green,
      maintenance: null,
      docs: null
    })
  }
  jest
    .mocked(createInstallationOctokit)
    .mockResolvedValue({octokit: api} as any)
  jest.mocked(db.query).mockResolvedValue({rows: [job]} as any)
  const run = async () => {
    await handleVerify(
      {
        octokit: api,
        repo: () => ({owner: 'a', repo: 'b'}),
        payload: {
          issue: {number: 5, pull_request: {}},
          repository,
          comment: {user},
          installation: {id: 9}
        }
      } as any,
      [],
      true
    )
    return createComment.mock.calls.at(-1)[0].body
  }
  expect(await run()).toContain('Full suite verified')
  check.conclusion = 'failure'
  expect(await run()).toContain('GitHub checks changed')
  pr.head.sha = 'c'.repeat(40)
  expect(await run()).toContain('revision changed')
  for (const call of jest.mocked(db.query).mock.calls)
    expect(call[0]).toMatch(/^SELECT/)
})
import {draft, isAllowedDraftPath} from './publisher'

test('isAllowedDraftPath permits verify-setup workflow only for verify-setup kind', () => {
  expect(isAllowedDraftPath('.github/workflows/prix-verify.yml', 'verify-setup')).toBe(true)
  expect(isAllowedDraftPath('.github/workflows/prix-verify.yml', 'tests')).toBe(false)
  expect(isAllowedDraftPath('.github/workflows/prix-verify.yml', 'ci')).toBe(false)
  expect(isAllowedDraftPath('.github/workflows/other.yml', 'verify-setup')).toBe(false)
  expect(isAllowedDraftPath('../escape.yml', 'verify-setup')).toBe(false)
  expect(isAllowedDraftPath('src/orders.test.ts', 'tests')).toBe(true)
})

test('isWorkflowPermissionError and formatVerificationError surface actionable GitHub App permission guidance', () => {
  const refusal422 = Object.assign(
    new Error(
      'Refusing to allow a GitHub App to create or update workflow `.github/workflows/prix-verify.yml` without `workflows` permission'
    ),
    {status: 422}
  )
  const forbidden403 = Object.assign(
    new Error('Resource not accessible by integration'),
    {status: 403}
  )
  const unrelated500 = Object.assign(new Error('Internal error'), {status: 500})

  expect(isWorkflowPermissionError(refusal422)).toBe(true)
  expect(isWorkflowPermissionError(forbidden403)).toBe(true)
  expect(isWorkflowPermissionError(unrelated500)).toBe(false)

  expect(formatVerificationError(refusal422, {setup: true})).toContain(
    'Workflows: Read and write'
  )
  expect(
    formatVerificationError(Object.assign(new Error('Unprocessable'), {status: 422}), {
      setup: true
    })
  ).toContain('Workflows: Read and write')
  expect(formatVerificationError(unrelated500)).toBe(
    'Could not start verification. Check your dashboard before retrying.'
  )
})

test('draft rethrows workflow permission 422 errors instead of masking them as 404', async () => {
  const refusal422 = Object.assign(
    new Error(
      'Refusing to allow a GitHub App to create or update workflow without `workflows` permission'
    ),
    {status: 422}
  )
  const getRef = jest.fn()
  const api = {
    git: {
      getCommit: async () => ({data: {tree: {sha: 't1'}}}),
      createTree: async () => ({data: {sha: 't2'}}),
      createCommit: async () => ({data: {sha: 'c2'}}),
      createRef: async () => {
        throw refusal422
      },
      getRef
    }
  }
  const pr = {
    number: 5,
    head: {ref: 'main', sha: 'c1', repo: {id: 1}},
    base: {repo: {id: 1}}
  }
  await expect(
    draft(
      api,
      {owner: 'o', repo: 'r'},
      pr,
      '.github/workflows/prix-verify.yml',
      'name: PRIX Verify\n',
      'verify-setup',
      'body',
      async () => {}
    )
  ).rejects.toThrow('workflows')
  expect(getRef).not.toHaveBeenCalled()
})

test('readiness rejects write flags before touching a job', async () => {
  const args = parsePrixCommand('!prix readiness --publish-test 123')
  expect(args.command).toBe('readiness')
  const createComment = jest.fn()
  await handleVerify(
    {
      payload: {issue: {number: 2, pull_request: {}}},
      repo: () => ({}),
      octokit: {issues: {createComment}}
    } as any,
    args.args,
    true
  )
  expect(createComment).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.stringContaining('without arguments')
    })
  )
})
test('test overlays require the original app, revision, PR and exact proposal', async () => {
  const old = process.env.APP_ID
  process.env.APP_ID = '42'
  try {
    const candidate = 'a'.repeat(40)
    const code = 'def test_sum():\n    assert add(1, 2) == 3'
    const body =
      '### PRIX test proposal · pytest · edge\n\nFor `sum.py` at `' +
      candidate +
      '` using pip.\n\nSuggested new file `test_sum.py`\n\n```python\n' +
      code +
      '\n```'
    const data = {
      issue_url: 'https://api.github.com/repos/user/repo/issues/4',
      body,
      user: {type: 'Bot'},
      performed_via_github_app: {id: 42}
    }
    const api = {issues: {getComment: async () => ({data})}}
    const job = {
      pr: 4,
      candidate,
      policy: {
        tests: ['test_sum.py'],
        runner: 'pytest',
        proposal: 2,
        proposalHash: createHash('sha256').update(body).digest('hex')
      }
    } as any
    expect(await overlay(job, api, {})).toEqual([
      {path: 'test_sum.py', content: Buffer.from(code).toString('base64')}
    ])
    for (const patch of [{pr: 44}, {candidate: 'b'.repeat(40)}])
      await expect(overlay({...job, ...patch}, api, {})).rejects.toThrow(
        'current revision'
      )
    data.performed_via_github_app.id = 43
    await expect(overlay(job, api, {})).rejects.toThrow('current revision')
    data.performed_via_github_app.id = 42
    data.body = body.replace('== 3', '== 4')
    await expect(overlay(job, api, {})).rejects.toThrow('Proposal changed')
  } finally {
    if (old === undefined) delete process.env.APP_ID
    else process.env.APP_ID = old
  }
})
test('coverage requires comparable passing samples and the same dependency lock', () => {
  const data = {
    ...good,
    baseline: {lock: digest, checks: {suite: {...pass, coverage: 50}}},
    candidate: {lock: digest, checks: {suite: {...pass, coverage: 85}}}
  }
  expect(
    assess({...policy, coverage: true}, 'full', data, green).coverage
  ).toEqual({before: 50, after: 85})
  data.candidate.lock = '0'.repeat(64)
  expect(
    assess({...policy, coverage: true}, 'full', data, green).coverage
  ).toBeNull()
})
test.each([
  [pass, pass, undefined, undefined, 'passed'],
  [pass, fail, undefined, fail, 'introduced'],
  [fail, pass, fail, undefined, 'resolved'],
  [fail, fail, fail, fail, 'pre-existing'],
  [fail, fail, pass, fail, 'flaky'],
  [pass, fail, undefined, pass, 'flaky'],
  [fail, pass, undefined, undefined, 'inconclusive'],
  [undefined, pass, undefined, undefined, 'inconclusive'],
  [fail, pass, {...fail, signature: 'different'}, undefined, 'inconclusive'],
  [fail, fail, fail, undefined, 'inconclusive'],
  [{status: 'timeout'}, pass, undefined, undefined, 'inconclusive']
] as const)('classifies comparison %#', (a, b, c, d, outcome) =>
  expect(classify(a, b, c, d)).toBe(outcome)
)
test('scopes earned evidence without promising unassessed checks', () => {
  const result = assess(policy, 'full', good, green)
  expect(result.verified).toBe(true)
  expect(result.readiness).toMatchObject({points: 75, incomplete: true})
  expect(
    assess(policy, 'full', good, {...green, maintenance: true, docs: true})
      .readiness
  ).toMatchObject({points: 100, incomplete: false})
  expect(assess(policy, 'focused', good, green).verified).toBe(false)
  expect(
    renderReport(
      {
        policy,
        repo: 'demo/example',
        candidate: 'b',
        baseline: 'a',
        scope: 'full'
      },
      result
    )
  ).toContain('node --test')
})
test.each([
  {tests: ['foo.test.js']},
  {install: true},
  {types: true},
  {build: true},
  {flags: ['Suppression']}
])('missing %j prevents badge', extra => {
  expect(assess({...policy, ...extra}, 'full', good, green)).toMatchObject({
    state: 'partial',
    verified: false
  })
})
test('rejects untyped worker fields, logs, spoofed outcomes and impossible counters', () => {
  for (const value of [
    {...good, rawLog: 'private'},
    {...good, verified: true},
    {
      ...good,
      baseline: {lock: null, checks: {suite: {status: 'pass', count: -3}}}
    },
    {...good, runtime: '<script>'}
  ])
    expect(evidence.safeParse(value).success).toBe(false)
})
test.each([0, 1])('count loss %d withholds full result', count => {
  const changed = {
    ...good,
    candidate: {lock: null, checks: {suite: {...pass, count}}}
  }
  expect(assess(policy, 'full', changed, green).verified).toBe(false)
})
test('test deletion, config tampering or disabled assertions withhold full verification', () => {
  for (const file of [
    {filename: 'a.test.ts', patch: '+test.skip("x")'},
    {filename: 'test_a.py', status: 'removed'},
    {filename: '.github/workflows/ci.yml'},
    {filename: 'package.json'}
  ])
    expect(riskFlags([file], false)).not.toHaveLength(0)
  expect(riskFlags([], true)).not.toHaveLength(0)
})
test('required inputs and failed checks override score', async () => {
  const api = {
    checks: {listForRef: jest.fn()},
    repos: {
      getCombinedStatusForRef: async () => ({
        data: {total_count: 0, statuses: []}
      })
    }
  }
  const pr = {head: {sha: 'head'}, mergeable: true}
  for (const [conclusion, expected] of [
    ['skipped', 'unknown'],
    ['failure', 'failed'],
    ['success', 'pass'],
    [null, 'unknown']
  ]) {
    api.checks.listForRef.mockResolvedValue({
      data: {total_count: 1, check_runs: [{name: 'build', conclusion}]}
    })
    expect(
      (await externalChecks(api, {}, pr, {...policy, required: ['build']})).ci
    ).toBe(expected)
  }
  expect(
    assess(policy, 'full', good, {ci: 'failed', merge: 'clean'}).verified
  ).toBe(false)
  expect(
    assess(policy, 'full', good, {ci: 'pass', merge: 'conflict'}).state
  ).toBe('failed')
  expect(
    assess(policy, 'full', good, {ci: 'unknown', merge: 'clean'}).state
  ).toBe('partial')
})
test('a duplicate skipped required check or incomplete page cannot count as green', async () => {
  const check = {name: 'build', conclusion: 'success'}
  for (const check_runs of [
    [check],
    [check, {...check, conclusion: 'skipped'}]
  ]) {
    const api = {
      checks: {listForRef: async () => ({data: {total_count: 2, check_runs}})},
      repos: {
        getCombinedStatusForRef: async () => ({
          data: {total_count: 0, statuses: []}
        })
      }
    }
    expect(
      (
        await externalChecks(
          api,
          {},
          {head: {sha: 'h'}, mergeable: true},
          {...policy, required: ['build']}
        )
      ).ci
    ).toBe('unknown')
  }
})
test('test commands include exact scoped paths and runner', () => {
  expect(commands({...policy, runner: 'jest', tests: ['a.test.ts']})).toContain(
    'node node_modules/jest/bin/jest.js --runInBand --ci --runTestsByPath a.test.ts'
  )
})
test('commands, tier limits and trusted settings', () => {
  for (const prefix of ['!', '/', ''])
    expect(parsePrixCommand(prefix + 'prix verify --full')).toMatchObject({
      command: 'verify',
      args: ['--full']
    })
  expect(
    ['free', 'starter', 'pro', 'pro_plus', 'team', 'other'].filter(paid)
  ).toEqual(['pro', 'pro_plus', 'team'])
  expect(
    parseConfig('verification: {enabled: false}').verification.enabled
  ).toBe(false)
  expect(() => parseConfig('verification: {runner: bash}')).toThrow()
  expect(() => parseConfig('verification: {command: echo}')).toThrow()
})

import {detectProjectEcosystem, renderActionsWorkflow} from './actions'

test('detects ecosystem and renders tailored verify --setup workflow templates', () => {
  expect(detectProjectEcosystem(new Set(['go.mod', 'main.go']))).toBe('go')
  expect(detectProjectEcosystem(new Set(['Cargo.toml', 'src/lib.rs']))).toBe('rust')
  expect(detectProjectEcosystem(new Set(['pom.xml']))).toBe('java')
  expect(detectProjectEcosystem(new Set(['app/Api.csproj']))).toBe('dotnet')
  expect(detectProjectEcosystem(new Set(['Gemfile']))).toBe('ruby')
  expect(detectProjectEcosystem(new Set(['composer.json']))).toBe('php')
  expect(detectProjectEcosystem(new Set(['package.json', 'requirements.txt']))).toBe('polyglot')

  expect(renderActionsWorkflow('go')).toContain('actions/setup-go@v5')
  expect(renderActionsWorkflow('rust')).toContain('dtolnay/rust-toolchain@stable')
  expect(renderActionsWorkflow('java')).toContain('actions/setup-java@v4')
  expect(renderActionsWorkflow('dotnet')).toContain('actions/setup-dotnet@v4')
  expect(renderActionsWorkflow('ruby')).toContain('ruby/setup-ruby@v1')
  expect(renderActionsWorkflow('php')).toContain('shivammathur/setup-php@v2')
  expect(renderActionsWorkflow('polyglot')).toContain('PRIX_CALLBACK_URL')
})
