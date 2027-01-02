import {
  annotateDiffWithLineNumbers,
  parseHunks,
  scoreFileRisk,
  packDiffsWithinBudget,
  isLineInDiffHunks,
  estimateTokens,
  snapLineToDiffEvidence
} from './diff-utils'

describe('diff-utils', () => {
  const samplePatch = [
    '@@ -10,4 +10,5 @@',
    ' const a = 1',
    '-const b = 2',
    '+const b = getValue()',
    '+if (!b) throw new Error("missing")',
    ' return a + b'
  ].join('\n')

  test('annotates unified diff with exact old and new line numbers', () => {
    const annotated = annotateDiffWithLineNumbers(samplePatch)
    expect(annotated).toContain('@@ -10,4 +10,5 @@')
    expect(annotated).toContain(' 10: const a = 1')
    expect(annotated).toContain('-11: const b = 2')
    expect(annotated).toContain('+11: const b = getValue()')
    expect(annotated).toContain('+12: if (!b) throw new Error("missing")')
    expect(annotated).toContain(' 13: return a + b')
  })

  test('parses hunks with exact added and removed lines', () => {
    const hunks = parseHunks(samplePatch)
    expect(hunks).toHaveLength(1)
    expect(hunks[0].oldStart).toBe(10)
    expect(hunks[0].newStart).toBe(10)
    expect(hunks[0].addedLines).toEqual([11, 12])
    expect(hunks[0].removedLines).toEqual([11])
  })

  test('scores security/auth diffs higher than docs and tests', () => {
    const authScore = scoreFileRisk(
      'src/auth/jwt-middleware.ts',
      '+const token = verify(req.headers.authorization)'
    )
    const testScore = scoreFileRisk(
      'src/utils.test.ts',
      '+expect(add(1, 2)).toBe(3)'
    )
    const docScore = scoreFileRisk('docs/README.md', '+Hello world')

    expect(authScore).toBeGreaterThan(testScore)
    expect(authScore).toBeGreaterThan(docScore)
  })

  test('packs highest-risk files first within token budget', () => {
    const files = [
      {filename: 'docs/notes.md', patch: '@@ -1,1 +1,1 @@\n+' + 'a'.repeat(400)},
      {filename: 'src/auth/login.ts', patch: '@@ -1,1 +1,1 @@\n+checkPassword(pw)'},
      {filename: 'src/billing/checkout.ts', patch: '@@ -1,1 +1,1 @@\n+await chargeCard()'}
    ]
    const packed = packDiffsWithinBudget(files, 80)
    expect(packed.included.map(f => f.filename)).toContain('src/auth/login.ts')
    expect(packed.omitted).toContain('docs/notes.md')
    expect(packed.totalEstimatedTokens).toBeLessThanOrEqual(80)
  })

  test('detects whether line numbers fall inside changed hunks', () => {
    expect(isLineInDiffHunks(11, samplePatch, 2)).toBe(true)
    expect(isLineInDiffHunks(14, samplePatch, 2)).toBe(true)
    expect(isLineInDiffHunks(200, samplePatch, 3)).toBe(false)
  })

  test('estimates tokens proportionally and handles empty input', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd'.repeat(10))).toBeGreaterThan(5)
  })

  test('snapLineToDiffEvidence corrects line-pin drift via verbatim evidence and flags missing evidence', () => {
    const patch = [
      '@@ -30,10 +30,12 @@',
      ' export function settle(gross: number, rate: number) {',
      '   const ok = gross > 0',
      '   if (!ok) return 0',
      '   const tag = "std"',
      '   const fee = 0',
      '+  const payout = gross * (1 - rate)',
      '+  return payout',
      ' }'
    ].join('\n')

    // Model drifted 5 lines up onto the function header
    const snapped = snapLineToDiffEvidence(
      patch,
      30,
      30,
      'const payout = gross * (1 - rate)'
    )
    expect(snapped.snapped).toBe(true)
    expect(snapped.startLine).toBe(35)
    expect(snapped.endLine).toBe(35)
    expect(snapped.evidenceMissing).toBe(false)

    // Fallback using unique backticked expression when evidence is omitted
    const fallback = snapLineToDiffEvidence(
      patch,
      30,
      30,
      undefined,
      'Unrounded float math in `gross * (1 - rate)` causes drift.'
    )
    expect(fallback.snapped).toBe(true)
    expect(fallback.startLine).toBe(35)

    // Hallucinated snippet not present anywhere in diff -> evidenceMissing: true
    const missing = snapLineToDiffEvidence(
      patch,
      35,
      35,
      'SELECT * FROM orders LIMIT ${limit}'
    )
    expect(missing.snapped).toBe(false)
    expect(missing.evidenceMissing).toBe(true)
  })
})
