import {
  verifyIssues,
  partitionDeterministicFindings,
  isSpeculativeUnseenAssumption,
  detectAiAuthoredPR,
  selectJudgeModel,
  judgeAllIssues,
  type VerifierClient
} from './verifier'
import type {ReviewIssue} from './schemas'

const makeIssue = (overrides: Partial<ReviewIssue> = {}): ReviewIssue => ({
  severity: 'major',
  type: 'security',
  title: 'SQL Injection',
  description: 'User input interpolated into SQL query',
  impact: 'Attackers can read or modify the database',
  confidence: 0.8,
  startLine: 11,
  endLine: 11,
  ...overrides
})

const patch = '@@ -10,3 +10,3 @@\n const x = 1\n-const y = 2\n+const y = db.query(`SELECT * FROM u WHERE id = ${id}`)\n return y'

describe('verifier (Pass-2 critic)', () => {
  test('rejects issues outside changed hunks deterministically (zero LLM call)', async () => {
    const chatStructured = jest.fn()
    const client: VerifierClient = {chatStructured, chat: jest.fn()}

    const res = await verifyIssues(
      [makeIssue({startLine: 500, endLine: 500})],
      patch,
      patch,
      'src/db.ts',
      client,
      true
    )

    expect(res.kept).toHaveLength(0)
    expect(res.rejected).toHaveLength(1)
    expect(res.rejected[0].reason).toMatch(/outside changed hunks/i)
    expect(chatStructured).not.toHaveBeenCalled()
  })

  test('filters false positives and adjusts confidence via structured verifier', async () => {
    const client: VerifierClient = {
      chatStructured: jest.fn().mockResolvedValue({
        decisions: [
          {index: 0, keep: true, adjustedConfidence: 0.95},
          {index: 1, keep: false, reason: 'Style nitpick'}
        ]
      }),
      chat: jest.fn()
    }

    const res = await verifyIssues(
      [
        makeIssue({title: 'SQL Injection', startLine: 11}),
        makeIssue({title: 'Add JSDoc comment', severity: 'info', startLine: 11})
      ],
      patch,
      patch,
      'src/db.ts',
      client,
      true
    )

    expect(res.kept).toHaveLength(1)
    expect(res.kept[0].title).toBe('SQL Injection')
    expect(res.kept[0].confidence).toBe(0.95)
    expect(res.rejected).toHaveLength(1)
    expect(res.rejected[0].reason).toBe('Style nitpick')
  })

  test('fails open if verifier LLM call throws', async () => {
    const client: VerifierClient = {
      chatStructured: jest.fn().mockRejectedValue(new Error('network blip')),
      chat: jest.fn()
    }

    const res = await verifyIssues([makeIssue()], patch, patch, 'src/db.ts', client, true)
    expect(res.kept).toHaveLength(1)
    expect(res.rejected).toHaveLength(0)
  })

  test('skips LLM call when verifier is disabled', async () => {
    const chatStructured = jest.fn()
    const client: VerifierClient = {chatStructured, chat: jest.fn()}

    const res = await verifyIssues([makeIssue()], patch, patch, 'src/db.ts', client, false)
    expect(res.kept).toHaveLength(1)
    expect(chatStructured).not.toHaveBeenCalled()
  })

  test('rejects speculative unseen-implementation claims in test files (gng#2#11)', async () => {
    const chatStructured = jest.fn()
    const client: VerifierClient = {chatStructured, chat: jest.fn()}
    const testPatch =
      "@@ -10,4 +10,4 @@\n+test('matches', () => {\n+  const out = filterProductsByPattern([{name: 'Starter Widget'}], 'widget')\n+  assert.equal(out.length, 1)\n+})"

    const speculative = makeIssue({
      type: 'logic',
      title: 'Case-sensitive pattern match assumption',
      description:
        "FilterProductsByPattern is called with pattern 'widget' but the product name is 'Starter Widget'. Unless the implementation explicitly normalizes case, JavaScript string matching is case-sensitive. The test assumes case-insensitive behavior without evidence."
    })

    expect(isSpeculativeUnseenAssumption(speculative, 'tests/search.test.js')).toBe(true)
    expect(isSpeculativeUnseenAssumption(speculative, 'src/services/search.js')).toBe(false)

    const res = await verifyIssues(
      [speculative],
      testPatch,
      testPatch,
      'tests/search.test.js',
      client,
      true
    )

    expect(res.kept).toHaveLength(0)
    expect(res.rejected).toHaveLength(1)
    expect(res.rejected[0].reason).toMatch(/speculative assumption/i)
    expect(chatStructured).not.toHaveBeenCalled()
  })

  test('passes relatedContext into verifier user prompt', async () => {
    const chatStructured = jest.fn().mockResolvedValue({
      decisions: [{index: 0, keep: false, reason: 'Helper already uses /i flag'}]
    })
    const client: VerifierClient = {chatStructured, chat: jest.fn()}

    const res = await verifyIssues(
      [makeIssue({startLine: 11, title: 'Possible case mismatch', description: 'Check case handling'})],
      patch,
      patch,
      'tests/search.test.js',
      client,
      true,
      "### src/services/search.js\n```\nconst matcher = new RegExp(rawPattern, 'i');\n```"
    )

    expect(chatStructured).toHaveBeenCalledTimes(1)
    expect(chatStructured.mock.calls[0][1]).toContain('Related PR Context')
    expect(chatStructured.mock.calls[0][1]).toContain("new RegExp(rawPattern, 'i')")
    expect(res.kept).toHaveLength(0)
  })

  test('protects subtle logic defects (inverted expiry, missing guard, rounding) in verifier prompt and keeps them', async () => {
    const logicPatch =
      '@@ -10,5 +10,5 @@\n function refund(order, now) {\n-  if (now < order.expiresAt) return 0\n+  if (now > order.expiresAt) return 0\n+  return order.total * 0.15\n }'
    const chatStructured = jest.fn().mockResolvedValue({
      decisions: [
        {index: 0, keep: true, adjustedConfidence: 0.9},
        {index: 1, keep: true, adjustedConfidence: 0.8},
        {index: 2, keep: true, adjustedConfidence: 0.75}
      ]
    })
    const client: VerifierClient = {chatStructured, chat: jest.fn()}
    const res = await verifyIssues(
      [
        makeIssue({type: 'logic', title: 'Inverted expiry check', startLine: 11, endLine: 11}),
        makeIssue({type: 'logic', title: 'Missing null/negative guard', startLine: 12, endLine: 12}),
        makeIssue({type: 'logic', title: 'Missing rounding on minor-unit refund math', startLine: 12, endLine: 12})
      ],
      logicPatch,
      logicPatch,
      'src/services/partial-refund.js',
      client,
      true
    )

    expect(chatStructured).toHaveBeenCalledTimes(1)
    const systemPrompt = chatStructured.mock.calls[0][0]
    expect(systemPrompt).toMatch(/inverted/i)
    expect(systemPrompt).toMatch(/null\/undefined\/NaN\/negative/i)
    expect(systemPrompt).toMatch(/rounding/i)
    expect(systemPrompt).toMatch(/cite the exact visible guard line/i)
    expect(res.kept).toHaveLength(3)
    expect(res.rejected).toHaveLength(0)
  })

  test('partitionDeterministicFindings auto-keeps confirmed static error hits and sends others to LLM verifier', () => {
    const candidates = [
      makeIssue({title: 'Missing RLS', startLine: 3, endLine: 3}),
      makeIssue({title: 'Leaked token', startLine: 18, endLine: 18}),
      makeIssue({title: 'Subtle logic bug', startLine: 45, endLine: 46})
    ]
    const staticFindings = [
      {line: 1, severity: 'error', rule: 'sql-rls'},
      {line: 18, severity: 'error', rule: 'secret-github-token'},
      {line: 45, severity: 'warning', rule: 'heuristic-note'}
    ]
    const {autoKept, needsVerify} = partitionDeterministicFindings(candidates, staticFindings)
    expect(autoKept.map(i => i.title)).toEqual(['Missing RLS', 'Leaked token'])
    expect(needsVerify.map(i => i.title)).toEqual(['Subtle logic bug'])
  })
})

describe('global judge & model inversion', () => {
  const origJudge = process.env.OPENROUTER_JUDGE_MODEL

  afterEach(() => {
    if (origJudge) {
      process.env.OPENROUTER_JUDGE_MODEL = origJudge
    } else {
      delete process.env.OPENROUTER_JUDGE_MODEL
    }
  })

  test('detects AI-authored PRs from branch prefixes and commit trailers', () => {
    expect(detectAiAuthoredPR(['feat: add login'], 'cursor/fix-auth').isAiAuthored).toBe(true)
    expect(
      detectAiAuthoredPR(['fix: bug\n\nCo-Authored-By: Claude <noreply@anthropic.com>'], 'feat/ui')
        .detectedAuthor
    ).toBe('anthropic')
    expect(detectAiAuthoredPR(['feat: human commit'], 'feat/profile').isAiAuthored).toBe(false)
  })

  test('selects opposing OPENROUTER_JUDGE_MODEL when configured', () => {
    process.env.OPENROUTER_JUDGE_MODEL = 'qwen/qwen3.7-flash'
    expect(
      selectJudgeModel('deepseek/deepseek-v4.1-flash', {
        isAiAuthored: true,
        detectedAuthor: 'anthropic',
        reason: 'trailer'
      })
    ).toBe('qwen/qwen3.7-flash')
  })

  test('scores, deduplicates, and filters below minScore', async () => {
    const client: VerifierClient = {
      chatStructured: jest.fn().mockResolvedValue({
        judgments: [
          {index: 0, score: 9, keep: true},
          {index: 1, score: 8, keep: true, duplicateOf: 0, reason: 'Same root cause'},
          {index: 2, score: 5, keep: true, reason: 'Minor nitpick'}
        ]
      }),
      chat: jest.fn()
    }

    const res = await judgeAllIssues(
      [
        {...makeIssue({title: 'SQLi main'}), filename: 'src/db.ts', agent: 'security'},
        {...makeIssue({title: 'SQLi dup'}), filename: 'src/db.ts', agent: 'bug-logic'},
        {...makeIssue({title: 'Minor hint'}), filename: 'src/util.ts', agent: 'perf-breaking'}
      ],
      client,
      {minScore: 7, enabled: true}
    )

    expect(res.kept).toHaveLength(1)
    expect(res.kept[0].title).toBe('SQLi main')
    expect(res.kept[0].judgeScore).toBe(9)
    expect(res.rejected).toHaveLength(2)
    expect(res.rejected[0].reason).toContain('Duplicate of issue #0')
  })
})
