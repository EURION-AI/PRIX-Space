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
})
