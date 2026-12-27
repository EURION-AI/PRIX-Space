import {draft} from './publisher'
import {ciRepair, eligibleLine} from './ci-repair'
import {parseConfig} from '../prix-config'
import {admit, verifyEligibility} from '../eligibility'
import {db} from '../supabase'
const mockChat = jest.fn()
jest.mock('../bot', () => ({
  Bot: class {
    chatStructured = mockChat
  }
}))
jest.mock('../eligibility', () => ({
  admit: jest.fn(),
  verifyEligibility: jest.fn()
}))
jest.mock('../supabase', () => ({db: {query: jest.fn()}}))
const repo = {owner: 'a', repo: 'b'}
const pr = {
  head: {sha: 'head', ref: 'feature', repo: {id: 1}},
  base: {repo: {id: 1}},
  number: 4
}
function fixture() {
  const api = {
    git: {
      getTree: async () => ({
        data: {
          tree: [{path: 'src/foo.ts', mode: '100644', sha: 'src', size: 50}]
        }
      }),
      getBlob: async () => ({
        data: {
          content: Buffer.from('const value: string = 42').toString('base64')
        }
      }),
      getCommit: jest.fn(async ({commit_sha}) => ({
        data: {
          tree: {sha: commit_sha === 'head' ? 'old' : 'next'},
          parents: [{sha: 'head'}]
        }
      })),
      createTree: jest.fn().mockResolvedValue({data: {sha: 'next'}}),
      createCommit: jest.fn().mockResolvedValue({data: {sha: 'new'}}),
      createRef: jest.fn(),
      getRef: jest.fn().mockResolvedValue({data: {object: {sha: 'new'}}})
    },
    pulls: {
      list: jest.fn().mockResolvedValue({data: []}),
      create: jest.fn().mockResolvedValue({data: {html_url: 'draft-url'}})
    },
    issues: {getComment: jest.fn()}
  }
  const check = jest.fn().mockResolvedValue(undefined)
  return {
    api,
    check,
    run: () =>
      draft(api, repo, pr, 'foo.test.ts', 'content', 'tests', 'summary', check)
  }
}
test('publishes a draft on a dedicated branch targeting the PR head', async () => {
  const f = fixture()
  expect(await f.run()).toBe('draft-url')
  expect(f.api.pulls.create).toHaveBeenCalledWith(
    expect.objectContaining({
      head: expect.stringMatching(/^prix\/tests-/),
      base: 'feature',
      draft: true
    })
  )
  expect(f.check).toHaveBeenCalledTimes(2)
})
test('recovers existing draft and never overwrites conflicting branch', async () => {
  const f = fixture()
  f.api.git.createRef.mockRejectedValue({status: 422})
  f.api.pulls.list.mockResolvedValue({data: [{html_url: 'existing'}]})
  expect(await f.run()).toBe('existing')
  f.api.git.getRef.mockResolvedValue({data: {object: {sha: 'head'}}})
  await expect(f.run()).rejects.toThrow(/changed/)
  expect(f.api.pulls.create).not.toHaveBeenCalled()
})
test('revocation stops publication', async () => {
  const f = fixture()
  f.check.mockRejectedValue(Error('revoked'))
  await expect(f.run()).rejects.toThrow()
  expect(f.api.git.createRef).not.toHaveBeenCalled()
})
test.each([
  ['src/a.test.ts', 'const a=2'],
  ['auth/foo.ts', 'return true'],
  ['src/app.ts', '// @ts-ignore'],
  ['src/app.ts', 'return process.env.VALUE'],
  ['src/app.ts', 'it.skip()'],
  ['../a.ts', 'return x']
])('blocks risky change %#', (p, line) =>
  expect(eligibleLine(p, line)).toBe(false)
)
test('CI creates a single-line proposal and a separate approval creates a draft without double billing', async () => {
  const f = fixture()
  const original = process.env.APP_ID
  process.env.APP_ID = '55'
  try {
    const ctx: any = {
      octokit: f.api,
      repo: () => repo,
      payload: {
        repository: {id: 1, owner: {id: 4}, full_name: 'a/b'},
        issue: {number: 4},
        comment: {id: 41}
      }
    }
    jest
      .mocked(verifyEligibility)
      .mockResolvedValue({plan: 'pro', eligible: true})
    jest.mocked(db.query).mockResolvedValue({rows: [{plan: 'pro'}]} as any)
    mockChat.mockResolvedValue({line: "const value: string = '42'"})
    const run = (approval?: number) =>
      ciRepair(
        ctx,
        pr,
        parseConfig(''),
        () => ({}) as any,
        [
          {
            diagnosis: {kind: 'TypeScript', line: 1, file: 'src/foo.ts'},
            jobId: 7
          }
        ],
        approval,
        async () => true
      )
    const body = await run()
    expect(body).toContain('job 7')
    expect(f.api.git.createRef).not.toHaveBeenCalled()
    const comment = {
      issue_url: 'https://api.github.com/repos/a/b/issues/4',
      user: {type: 'Bot'},
      performed_via_github_app: {id: 55},
      body
    }
    f.api.issues.getComment.mockResolvedValueOnce({
      data: {...comment, user: {type: 'User'}}
    })
    await expect(run(42)).rejects.toThrow()
    f.api.issues.getComment.mockResolvedValue({data: comment})
    expect(await run(42)).toContain('draft-url')
    expect(admit).toHaveBeenCalledTimes(1)
    expect(mockChat).toHaveBeenCalledTimes(1)
  } finally {
    if (original === undefined) delete process.env.APP_ID
    else process.env.APP_ID = original
  }
})
