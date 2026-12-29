import {
  hashString,
  getFixCacheKey,
  shouldSkipDiff,
  getCachedResponse,
  setCachedResponse,
  getCachedValidation,
  setCachedValidation,
  markFailedFix,
  hasFailedFix,
  clearFailedFixCache
} from './cache'
import {parseReviewCommentBody} from './comment-parser'
import {
  shouldSkipReviewedHead,
  formatSkippedReviewComment
} from './review-policy'

describe('review/cache & review/comment-parser', () => {
  beforeEach(() => {
    clearFailedFixCache()
  })

  test('hashString is deterministic and generates compact keys', () => {
    expect(hashString('abc')).toBe(hashString('abc'))
    expect(hashString('abc')).not.toBe(hashString('xyz'))
    expect(getFixCacheKey('src/a.ts', 1, 5, 'const x = 1')).toContain('src/a.ts:1-5:')
  })

  test('shouldSkipDiff skips comment-only and whitespace-only diffs', () => {
    const commentsOnly = [
      '@@ -1,2 +1,2 @@',
      '--- a/foo.ts',
      '+++ b/foo.ts',
      '-// old comment',
      '+// new comment',
      '+   '
    ].join('\n')

    const realCode = [
      '@@ -1,2 +1,2 @@',
      '-const x = 1',
      '+const x = 2'
    ].join('\n')

    expect(shouldSkipDiff(commentsOnly)).toBe(true)
    expect(shouldSkipDiff(realCode)).toBe(false)
  })

  test('response, validation, and failed-fix caches store and retrieve entries', () => {
    setCachedResponse('resp-1', '{"issues":[]}')
    expect(getCachedResponse('resp-1')).toBe('{"issues":[]}')
    expect(getCachedResponse('missing')).toBeNull()

    setCachedValidation('val-1', true)
    expect(getCachedValidation('val-1')).toEqual({valid: true, error: undefined})

    markFailedFix('fix-1')
    expect(hasFailedFix('fix-1')).toBe(true)
    clearFailedFixCache()
    expect(hasFailedFix('fix-1')).toBe(false)
  })

  test('parseReviewCommentBody extracts severity, title, description, confidence, and diff', () => {
    const body = [
      '🔴 security | Critical',
      '',
      '*SQL Injection*',
      '',
      'User input is interpolated directly into query.',
      '',
      '**Confidence:** ✅ **High** (92%)',
      '',
      '<details>',
      '<summary>🛠 Suggested Fix</summary>',
      '',
      '```diff',
      '-query(`SELECT * FROM u WHERE id = ${id}`)',
      '+query("SELECT * FROM u WHERE id = $1", [id])',
      '```',
      '',
      '</details>'
    ].join('\n')

    const parsed = parseReviewCommentBody(body, 'src/db.ts', 42)
    expect(parsed).not.toBeNull()
    expect(parsed!.severity).toBe('critical')
    expect(parsed!.filename).toBe('src/db.ts')
    expect(parsed!.startLine).toBe(42)
    expect(parsed!.confidence).toBeCloseTo(0.92, 2)
    expect(parsed!.remedy).toContain('SELECT * FROM u WHERE id = $1')
  })

  test('shouldSkipReviewedHead bypasses duplicate-commit skip on explicit force review', () => {
    const prior = ['aaa111', 'bbb222']
    expect(shouldSkipReviewedHead(prior, 'aaa111', false)).toBe(true)
    expect(shouldSkipReviewedHead(prior, 'ccc333', false)).toBe(false)
    expect(shouldSkipReviewedHead(prior, 'aaa111', true)).toBe(false)
    expect(shouldSkipReviewedHead(prior, 'aaa111')).toBe(true)
  })

  test('formatSkippedReviewComment renders friendly skipped notice instead of failure', () => {
    expect(
      formatSkippedReviewComment('This commit was already reviewed by PRIX.')
    ).toBe(
      'ℹ️ **Force Review Skipped** — This commit was already reviewed by PRIX.'
    )
    expect(formatSkippedReviewComment('   ')).toContain('Force Review Skipped')
    expect(formatSkippedReviewComment()).not.toContain('Force Review Failed')
  })
})
