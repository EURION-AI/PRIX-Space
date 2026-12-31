import {describe, expect, test} from '@jest/globals'
import {
  TIER_LIMITS,
  TOKEN_BUDGET,
  SENSITIVE_FILE_PATTERNS,
  smartTruncate,
  detectIssueMode,
  validateFileExistsInTree,
  extractRelevantSnippet,
  generateCompactFallback
} from './issue-planner'
import {formatPlanAsComment, parsePlanResponse} from './planner/formatting'

describe('issue-planner characterization helpers', () => {
  test('TIER_LIMITS defines all five plans with monotonic file limits', () => {
    expect(Object.keys(TIER_LIMITS).sort()).toEqual([
      'free',
      'pro',
      'pro_plus',
      'starter',
      'team'
    ])
    expect(TIER_LIMITS.free.maxFiles).toBeLessThanOrEqual(
      TIER_LIMITS.starter.maxFiles
    )
    expect(TIER_LIMITS.starter.maxFiles).toBeLessThanOrEqual(
      TIER_LIMITS.pro.maxFiles
    )
    expect(TIER_LIMITS.pro.maxFiles).toBeLessThanOrEqual(
      TIER_LIMITS.team.maxFiles
    )
  })

  test('smartTruncate returns short input untouched and truncates at safe boundary', () => {
    const short = 'export const a = 1\n'
    expect(smartTruncate(short, 100)).toBe(short)

    const long =
      'const header = 1\n'.repeat(10) +
      '\nexport function targetFn() {\n  return 42\n}\n' +
      'const tail = 2\n'.repeat(30)
    const out = smartTruncate(long, 320)
    expect(out.length).toBeLessThan(long.length)
    expect(out).toContain('[truncated')
  })

  test('detectIssueMode classifies issue categories deterministically', () => {
    expect(
      detectIssueMode('Fix mobile nav button', 'Layout breaks on small screens')
    ).toBe('ui')
    expect(
      detectIssueMode('Add REST endpoint', 'Query database from server')
    ).toBe('backend')
    expect(
      detectIssueMode('Slow dashboard render', 'Optimize cache lookup')
    ).toBe('performance')
    expect(detectIssueMode('Patch XSS vulnerability', 'Escape input')).toBe(
      'security'
    )
    // Characterize precedence: backend matches "auth" before security
    expect(detectIssueMode('Harden auth', 'Check session')).toBe('backend')
    expect(detectIssueMode('Update README', 'Add logo')).toBe('general')
  })

  test('validateFileExistsInTree normalizes leading slash and backslashes', () => {
    const files = ['src/index.ts', 'src/utils/helper.ts', 'README.md']
    expect(validateFileExistsInTree('/src/index.ts', files)).toBe(true)
    expect(validateFileExistsInTree('src\\utils\\helper.ts', files)).toBe(true)
    expect(validateFileExistsInTree('src/missing.ts', files)).toBe(false)
  })

  test('extractRelevantSnippet returns bounded lines around matches', () => {
    const content = Array.from({length: 40}, (_, i) => `line ${i}`).join('\n')
    const snippet = extractRelevantSnippet(content, 'line 20', 8)
    expect(snippet).toContain('line 20')
    expect(snippet.split('\n').length).toBeLessThanOrEqual(8)
    expect(extractRelevantSnippet(content, 'no-such-token', 8)).toBe('')
    expect(TOKEN_BUDGET.MAX_SNIPPET_LINES).toBeGreaterThan(0)
  })

  test('generateCompactFallback includes mode guidance and file basenames', () => {
    const md = generateCompactFallback(
      'Add export button',
      ['src/a.ts', 'src/b.ts'],
      'ui'
    )
    expect(md).toContain('## Compact Implementation Plan')
    expect(md).toContain('components')
    expect(md).toContain('a.ts, b.ts')
    expect(md).toContain('Compact Fallback Mode')
  })

  test('SENSITIVE_FILE_PATTERNS blocks env files', () => {
    expect(SENSITIVE_FILE_PATTERNS.some(re => re.test('.env'))).toBe(true)
    expect(SENSITIVE_FILE_PATTERNS.some(re => re.test('.env.local'))).toBe(true)
  })

  test('parsePlanResponse collapses repeated headings and extracts structured phases, files, checklist, and prompts', () => {
    const raw = [
      '# Senior Backend Engineer: Refund Retry Queue',
      '',
      '## 1. Understanding',
      'Implement an idempotent retry queue for failed refund webhooks.',
      '',
      '## 2. Affected Files',
      '- `src/services/billing.js` — Retry queue logic',
      '- `src/routes/api.js` — Webhook endpoints',
      '',
      '## 3. Implementation Phases',
      '',
      '### ### Phase 1: Database Schema',
      '- Add retry_queue migration',
      '- Risk: Migration lock on large tables',
      '',
      '```',
      'Create the retry_queue SQL migration.',
      '```',
      '',
      '  ### ### ### Phase 2: Retry Worker',
      '- Poll pending retries with exponential backoff',
      '',
      '```',
      'Implement the retry worker with 5 max attempts.',
      '```',
      '',
      '## 5. Testing Checklist',
      '- [ ] Duplicate webhook returns 200',
      '- [ ] 5th failure marks dead_letter'
    ].join('\n')

    const parsed = parsePlanResponse(raw)
    expect(parsed.rawMarkdown).not.toMatch(/###\s+###/)
    expect(parsed.rawMarkdown).toContain('### Phase 1: Database Schema')
    expect(parsed.rawMarkdown).toContain('### Phase 2: Retry Worker')
    expect(parsed.understanding).toContain('idempotent retry queue')
    expect(parsed.relevantAreas).toEqual([
      'src/services/billing.js',
      'src/routes/api.js'
    ])
    expect(parsed.phases).toHaveLength(2)
    expect(parsed.phases[0]).toMatchObject({
      title: 'Database Schema',
      tasks: ['Add retry_queue migration'],
      risks: ['Migration lock on large tables']
    })
    expect(parsed.phases[1].title).toBe('Retry Worker')
    expect(parsed.testingChecklist).toEqual([
      'Duplicate webhook returns 200',
      '5th failure marks dead_letter'
    ])
    expect(parsed.aiPrompts).toHaveLength(2)

    // Missing Combined AI Prompt should now be auto-appended because phases.length > 0
    const formatted = formatPlanAsComment(parsed)
    expect(formatted).toContain('### Combined AI Prompt')
    expect(formatted).toContain('Phase 1: Database Schema')
    expect(formatted).toContain('Phase 2: Retry Worker')

    // Existing numbered "## 6. Combined AI Prompt" must NOT get a duplicate "### Combined AI Prompt"
    const alreadyHas = parsePlanResponse(raw + '\n\n## 6. Combined AI Prompt\n```\nFull prompt\n```')
    const formattedOnce = formatPlanAsComment(alreadyHas)
    const matches = formattedOnce.match(/combined ai prompt/gi) || []
    expect(matches).toHaveLength(1)
  })
})
