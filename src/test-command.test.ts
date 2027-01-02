import {handleTestCommand, frameworkFor, detectTestProfile, validProposal} from './test-command'
import {parsePrixCommand} from './command-parser'
import {
  admit,
  canAccessSelectedRepo,
  verifyEligibility,
  DuplicateTestRequest
} from './eligibility'
import {db} from './supabase'
const mockChat = jest.fn()
jest.mock('./bot', () => ({
  Bot: class {
    chatStructured = mockChat
  }
}))
jest.mock('./supabase', () => ({db: {query: jest.fn()}}))
jest.mock('./eligibility', () => ({
  canAccessSelectedRepo: jest.fn(),
  verifyEligibility: jest.fn(),
  admit: jest.fn(),
  DuplicateTestRequest: class extends Error {}
}))
const code =
  "import {sum} from './sum'; test('adds',()=>expect(sum(2,3)).toBe(5))"
function fixture(config = '') {
  const user = {login: 'a', id: 1}
  const pr = {base: {sha: 'base'}, head: {sha: 'head'}, state: 'open'}
  const get = jest.fn().mockResolvedValue({data: pr})
  const createComment = jest.fn()
  const blobs: Record<string, string> = {
    src: 'export function sum(a,b){return a+b}',
    tests: 'test("fixture",()=>expect(sum(1,1)).toBe(2))',
    cfg: config,
    pkg: '{"devDependencies":{"vitest":"1"}}'
  }
  const entry = (path: string, sha: string) => ({
    path,
    sha,
    mode: '100644',
    size: 200
  })
  const files = [
    entry('sum.ts', 'src'),
    entry('package.json', 'pkg'),
    entry('sum.spec.ts', 'tests'),
    entry('pnpm-lock.yaml', 'lock')
  ]
  const git = {
    getTree: jest.fn(async ({tree_sha}) => ({
      data: {tree: tree_sha === 'base' ? [entry('.prix.yml', 'cfg')] : files}
    })),
    getBlob: jest.fn(async ({file_sha}) => ({
      data: {
        encoding: 'base64',
        content: Buffer.from(blobs[file_sha]).toString('base64')
      }
    }))
  }
  const ctx: any = {
    repo: () => ({owner: 'a', repo: 'b'}),
    payload: {
      repository: {owner: user, full_name: 'a/b', private: false},
      issue: {number: 4, pull_request: {}},
      comment: {id: 33, user},
      installation: {id: 5}
    },
    octokit: {
      git,
      issues: {createComment},
      repos: {
        getCollaboratorPermissionLevel: async () => ({
          data: {permission: 'write', user}
        })
      },
      pulls: {
        get,
        listFiles: async () => ({
          data: [{filename: 'sum.ts', sha: 'src', patch: '+return a+b'}]
        })
      }
    }
  }
  const run = (cmd = '!prix test') =>
    handleTestCommand(ctx, parsePrixCommand(cmd), () => ({}) as any)
  return {run, createComment, blobs, ctx, get, git, files}
}
beforeEach(() => {
  jest.mocked(canAccessSelectedRepo).mockReset().mockResolvedValue(true)
  jest
    .mocked(verifyEligibility)
    .mockResolvedValue({eligible: true, plan: 'free'})
  jest.mocked(admit).mockReset().mockResolvedValue('free')
  mockChat.mockResolvedValue({code})
})
test.each(['', ' --unit', ' --integration', ' --edge-cases', ' --coverage'])(
  'test proposal %s',
  async flag => {
    const f = fixture('rules: [Use fixtures]')
    await f.run('/prix test' + flag)
    expect(admit).toHaveBeenCalledWith(f.ctx, 'fix', false, 'free', 33)
    const prompt = JSON.parse(mockChat.mock.calls[0][1])
    expect(prompt).toMatchObject({
      filename: 'sum.ts',
      output: 'sum.prix.spec.ts',
      mode: flag.trim() || 'balanced',
      manager: 'pnpm',
      framework: 'vitest',
      rules: ['Use fixtures']
    })
    expect(prompt.example).toContain('fixture')
    expect(f.createComment.mock.calls[0][0].body).toContain(code)
    expect(f.createComment.mock.calls[0][0].body).toContain(
      'Measured coverage unavailable'
    )
    expect(db.query).toHaveBeenCalledTimes(1)
  }
)
test.each([
  'permission',
  'stale',
  'unknown',
  'disabled',
  'ignored',
  'symlink',
  'secret',
  'quota',
  'flags',
  'closed',
  'issue',
  'collision'
])('blocks %s before admission', async mode => {
  const f = fixture(
    mode === 'disabled'
      ? 'features: {test_generation: false}'
      : mode === 'ignored'
        ? 'ignore: ["*.ts"]'
        : ''
  )
  if (mode === 'permission')
    jest.mocked(canAccessSelectedRepo).mockResolvedValue(false)
  if (mode === 'stale')
    f.get.mockResolvedValueOnce({
      data: {state: 'open', base: {sha: 'base'}, head: {sha: 'prior'}}
    })
  if (mode === 'unknown') {
    f.blobs.pkg = '{}'
    f.blobs.tests = '// no test framework'
  }
  if (mode === 'symlink') f.files[0].mode = '120000'
  if (mode === 'secret') f.blobs.src = 'const token="secret-value"'
  if (mode === 'quota')
    jest
      .mocked(verifyEligibility)
      .mockResolvedValue({eligible: false, plan: 'free'})
  if (mode === 'closed') f.get.mockResolvedValue({data: {state: 'closed'}})
  if (mode === 'issue') delete f.ctx.payload.issue.pull_request
  if (mode === 'collision')
    f.files.push({...f.files[0], path: 'sum.prix.spec.ts'})
  await f.run(mode === 'flags' ? '!prix test --unit --coverage' : '!prix test')
  expect(admit).not.toHaveBeenCalled()
  expect(mockChat).not.toHaveBeenCalled()
})
test('duplicate claims do no model work', async () => {
  jest.mocked(admit).mockRejectedValueOnce(new DuplicateTestRequest())
  const f = fixture()
  await f.run()
  expect(mockChat).not.toHaveBeenCalled()
  expect(f.createComment).not.toHaveBeenCalled()
})
test('deselection during generation prevents publication but retains accounting', async () => {
  jest
    .mocked(canAccessSelectedRepo)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true)
    .mockResolvedValue(false)
  const f = fixture()
  await f.run()
  expect(db.query).toHaveBeenCalled()
  expect(f.createComment).not.toHaveBeenCalled()
})
test('config command reads only trusted base and uses no allowance', async () => {
  const f = fixture('features: {ci_analysis: false}')
  await f.run('!prix config')
  expect(f.git.getTree).toHaveBeenCalledTimes(1)
  expect(f.git.getTree).toHaveBeenCalledWith(
    expect.objectContaining({tree_sha: 'base'})
  )
  expect(f.createComment.mock.calls[0][0].body).toContain('ci_analysis: false')
  expect(admit).not.toHaveBeenCalled()
})
test('detects supported frameworks conservatively', () => {
  expect(frameworkFor(false, new Set(['jest.config.js']), '')).toBe('jest')
  expect(frameworkFor(false, new Set(['jest.config.js']), 'vitest')).toBeNull()
  expect(frameworkFor(false, new Set(), '{"scripts":{"test":"node --test"}}')).toBe('node:test')
  expect(frameworkFor(true, new Set(), 'pytest==8')).toBe('pytest')
  expect(
    validProposal('def test_sum():\n    assert sum([1,2]) == 3', 'pytest')
  ).toBe(true)
  expect(validProposal('def test_sum():\n    assert True', 'pytest')).toBe(
    false
  )
  expect(
    validProposal(
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('adds', () => { assert.strictEqual(sum(2, 3), 5) })",
      'node:test'
    )
  ).toBe(true)
  expect(
    validProposal("test('bad', () => { assert.ok(true) })", 'node:test')
  ).toBe(false)
})
test.each([
  'test("x",()=>{})',
  code + '; test("empty",()=>{})',
  code + ' {',
  "test('x',()=>{ /* expect(sum(2,3)).toBe(5) */ })",
  "it('x',()=>expect(value).toBe(value))",
  code.replace('test(', 'it.skip('),
  code.replace('sum(2,3)', 'true'),
  code + '\n```',
  code + '; fetch(url)',
  code + '; process.env.X'
])('rejects unsafe or empty proposal %#', s =>
  expect(validProposal(s, 'jest')).toBe(false)
)

test('validates multi-language test proposals and rejects unsafe/trivial ones', () => {
  expect(validProposal('package p\nimport "testing"\nfunc TestSum(t *testing.T) { if sum(1,2) != 3 { t.Fatalf("bad") } }', 'go:test')).toBe(true)
  expect(validProposal('func TestBad(t *testing.T) { t.Skip("x") }', 'go:test')).toBe(false)
  expect(validProposal('#[test]\nfn test_sum() { assert_eq!(sum(1, 2), 3); }', 'cargo:test')).toBe(true)
  expect(validProposal('#[test]\nfn test_bad() { assert!(true); }', 'cargo:test')).toBe(false)
  expect(validProposal('class T { @Test void adds() { assertEquals(3, sum(1, 2)); } }', 'junit')).toBe(true)
  expect(validProposal('class T { @Test void bad() { assertTrue(true); } }', 'junit')).toBe(false)
  expect(validProposal('public class T { [Fact] public void Adds() { Assert.Equal(3, Sum(1, 2)); } }', 'xunit')).toBe(true)
  expect(validProposal('class T(unittest.TestCase):\n    def test_sum(self):\n        self.assertEqual(add(1, 2), 3)', 'unittest')).toBe(true)
  expect(validProposal('class T(unittest.TestCase):\n    def test_bad(self):\n        self.assertTrue(True)', 'unittest')).toBe(false)
  expect(validProposal('RSpec.describe Sum do\n  it "adds" do\n    expect(Sum.add(1, 2)).to eq(3)\n  end\nend', 'rspec')).toBe(true)
  expect(validProposal('class SumTest extends TestCase { public function testAdd() { $this->assertEquals(3, add(1, 2)); } }', 'phpunit')).toBe(true)
  expect(validProposal("import {test, expect} from 'bun:test'; test('adds', () => { expect(sum(1, 2)).toBe(3) })", 'bun:test')).toBe(true)
})

test('detectTestProfile walks monorepo manifests and falls back to existing test conventions', async () => {
  expect(frameworkFor(false, new Set(['bunfig.toml']), '{}')).toBe('bun:test')
  expect(frameworkFor(false, new Set(['.mocharc.json']), '{}')).toBe('mocha')
  expect(frameworkFor(true, new Set(), 'unittest')).toBe('unittest')

  const goFiles = new Set(['services/api/go.mod', 'services/api/handler.go', 'services/api/handler_test.go'])
  const goProfile = await detectTestProfile('services/api/handler.go', goFiles, async p =>
    p.endsWith('_test.go') ? 'package api\nfunc TestHandler(t *testing.T) {}' : 'module example.com/api'
  )
  expect(goProfile?.framework).toBe('go:test')

  // No manifest at all — infers runner from existing test file convention
  const fallbackFiles = new Set(['src/math.ts', 'src/other.test.ts'])
  const fallback = await detectTestProfile('src/math.ts', fallbackFiles, async p =>
    p.endsWith('.test.ts') ? "import {test, expect} from 'bun:test'\ntest('ok', () => expect(fn()).toBe(1))" : ''
  )
  expect(fallback?.framework).toBe('bun:test')
})

test('supports --file targeting and reports specific skip reasons', async () => {
  const f = fixture()
  f.files.push({path: 'other.ts', sha: 'other', mode: '100644', size: 100})
  f.blobs.other = 'export function sub(a,b){return a-b}'
  await f.run('!prix test --file missing.ts')
  expect(admit).not.toHaveBeenCalled()
  expect(f.createComment.mock.calls[0][0].body).toContain('missing.ts')
  expect(f.createComment.mock.calls[0][0].body).toContain('No quota used')
})

test('validProposal allows destructured node:assert helpers and safe comments mentioning fetch', () => {
  const destructured = [
    "import {test} from 'node:test'",
    "import {strictEqual} from 'node:assert/strict'",
    '// ensures helper does not call fetch or mutate process.env',
    "test('adds', () => { strictEqual(add(1, 2), 3) })"
  ].join('\n')
  expect(validProposal(destructured, 'node:test')).toBe(true)

  const realFetch = [
    "import {test} from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('calls net', async () => { assert.ok(await fetch('https://x')) })"
  ].join('\n')
  expect(validProposal(realFetch, 'node:test')).toBe(false)
})
