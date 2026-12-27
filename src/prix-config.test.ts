import {
  parseConfig,
  ignored,
  readConfig,
  allowReview,
  meetsSeverity,
  ConfigError
} from './prix-config'
import {trackFindings, fingerprint, triage} from './follow-ups'
import {canAccessSelectedRepo} from './eligibility'
jest.mock('./eligibility', () => ({canAccessSelectedRepo: jest.fn()}))

test.each([
  'null',
  'review: {enabled: 1}',
  'review: {unknown: true}',
  'features: {agent: true}',
  'automation: {auto_merge: true}',
  'automation: {auto_fix: true}',
  'review: {}\nreview: {}',
  'rules: &a [*a]',
  'language: !!foo hi',
  'ignore: ["../*"]',
  'suppressions: [{reason: ""}]',
  'rules: [test]\n---\nrules: []',
  'x'.repeat(16385)
])('invalid YAML setting %# rejected', s => {
  expect(() => parseConfig(s)).toThrow(ConfigError)
})
test('base settings gate manual and automatic reviews, drafts, ignored paths and severity', () => {
  const config = parseConfig(
    'review: {auto_review: false, severity: medium}\nignore: ["dist/**","**/*.generated.ts"]'
  )
  expect(allowReview(config, false, false)).toBe(false)
  expect(allowReview(config, true, true)).toBe(false)
  expect(allowReview(config, true, false)).toBe(true)
  expect(
    allowReview(parseConfig('review: {enabled: false}'), true, false)
  ).toBe(false)
  expect(
    allowReview(parseConfig('review: {review_drafts: true}'), false, true)
  ).toBe(true)
  expect(meetsSeverity(config, 'minor')).toBe(false)
  expect(meetsSeverity(config, 'major')).toBe(true)
  expect(ignored(config, 'dist/foo.js')).toBe(true)
  expect(ignored(config, 'x/y.generated.ts')).toBe(true)
  expect(ignored(config, 'src/test.ts')).toBe(false)
})
test('unreadable, truncated and symlink trees never grant defaults', async () => {
  const repo = {owner: 'a', repo: 'b'}
  const api = {git: {getTree: jest.fn()}}
  api.git.getTree
    .mockRejectedValueOnce(Error('404'))
    .mockResolvedValueOnce({data: {truncated: true}})
    .mockResolvedValueOnce({
      data: {tree: [{path: '.prix.yml', mode: '120000'}]}
    })
    .mockResolvedValueOnce({data: {tree: []}})
  for (let i = 0; i < 3; i++)
    await expect(readConfig(api, repo, 'base')).rejects.toThrow()
  expect((await readConfig(api, repo, 'base')).exists).toBe(false)
  expect(api.git.getTree).toHaveBeenCalledWith({...repo, tree_sha: 'base'})
})
const id = fingerprint('bug', 'Bad lookup', 'lookup', 'return x.id')
const item = {
  path: 'new.ts',
  message: 'Finding\n<!-- prix-finding:' + id + ' -->',
  confidence: 'High'
}
const root = {
  id: 1,
  body: item.message,
  path: 'old.ts',
  user: {type: 'Bot', login: 'prix-ai-automation[bot]'}
}
const rename = new Map([['old.ts', 'new.ts']])
test.each([
  ['fixed', 0, 1],
  ['reopen', 0, 1],
  ['partial', 0, 0],
  ['intentional', 0, 0],
  ['debt', 0, 0],
  ['false-positive', 0, 0],
  ['debt', 1, 1]
] as const)('finding state %s expiry=%d', (status, expiry, count) => {
  const reply = {
    ...root,
    id: 2,
    in_reply_to_id: 1,
    body: '<!-- prix-decision:' + status + ':' + expiry + ' -->'
  }
  const result = trackFindings(
    [{...item}],
    [root, reply],
    rename,
    parseConfig('')
  )
  expect(result.keep).toHaveLength(count)
  expect(result.summary).toContain(count ? '1 reopened' : '0 reopened')
})
test('non-bot marker never suppresses a finding and file-scoped suppression expires', () => {
  const config = parseConfig(
    'suppressions: [{path: new.ts, id: "' +
      id +
      '", reason: intentional, until: "2027-01-01"}]'
  )
  expect(trackFindings([item], [], rename, config, 0).keep).toHaveLength(0)
  expect(
    trackFindings(
      [item],
      [{...root, user: {type: 'User', login: 'alice'}}],
      rename,
      config,
      Date.parse('2028-01-01')
    ).keep
  ).toHaveLength(1)
  expect(
    trackFindings([item], [root], new Map(), parseConfig('')).keep
  ).toHaveLength(1)
  expect(
    trackFindings([item], [root], rename, parseConfig('')).keep
  ).toHaveLength(0)
})
test('triage accepts only maintainers and requires reasons and valid expiry', async () => {
  jest.mocked(canAccessSelectedRepo).mockResolvedValue(true)
  const reply = jest.fn()
  const permission = jest
    .fn()
    .mockResolvedValue({data: {permission: 'maintain', user: {id: 2}}})
  const ctx: any = {
    repo: () => ({owner: 'a', repo: 'b'}),
    payload: {
      installation: {id: 9},
      pull_request: {state: 'open', number: 8},
      comment: {id: 3, user: {id: 2, login: 'alice'}, in_reply_to_id: 1}
    },
    octokit: {
      repos: {getCollaboratorPermissionLevel: permission},
      pulls: {
        getReviewComment: async () => ({data: root}),
        createReplyForReviewComment: reply
      }
    }
  }
  permission.mockResolvedValueOnce({data: {permission: 'read', user: {id: 2}}})
  await triage(ctx, ['fixed', 'reason'])
  expect(reply).not.toHaveBeenCalled()
  await triage(ctx, ['fixed'])
  await triage(ctx, ['intentional', 'until=2000-01-01', 'reason'])
  await triage(ctx, ['debt', 'until=2099-01-01', 'reason'])
  expect(
    reply.mock.calls.map(c => c[0].body.startsWith('<!-- prix-decision:'))
  ).toEqual([false, false, true])
})
