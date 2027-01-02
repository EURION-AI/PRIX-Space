import {describe, expect, test} from '@jest/globals'
import {
  sanitizeText,
  startReviewTimer,
  getReviewDuration,
  Commenter
} from './commenter'
import {
  mapConfidence,
  generateEliteAIPrompt,
  extractFunctionName,
  extractCodeContext
} from './commenter/formatting'
import {als} from './context'

describe('commenter characterization helpers', () => {
  test('sanitizeText strips control characters and replaces replacement char', () => {
    expect(sanitizeText('')).toBe('')
    expect(sanitizeText('hello\x00\x07world\x1F\x7F!')).toBe('helloworld!')
    expect(sanitizeText('keep\nlines\tand\rbreaks')).toBe(
      'keep\nlines\tand\rbreaks'
    )
    expect(sanitizeText('bad \uFFFD char')).toBe('bad ⚠️ char')
  })

  test('review timer formats elapsed duration in seconds and minutes', () => {
    const realNow = Date.now
    try {
      Date.now = () => 1_000_000
      startReviewTimer()
      expect(getReviewDuration()).toBe('0s')

      Date.now = () => 1_042_000
      expect(getReviewDuration()).toBe('42s')

      Date.now = () => 1_125_000
      expect(getReviewDuration()).toBe('2m 5s')
    } finally {
      Date.now = realNow
    }
  })

  test('Commenter.hasReviewedCommit uses in-memory cache and falls back to priorReviews', async () => {
    const commenter = new Commenter()
    const priorSpy = jest
      .spyOn(commenter as any, 'priorReviews')
      .mockResolvedValue(['abc123', 'def456'])

    expect(await commenter.hasReviewedCommit(7, 'abc123')).toBe(true)
    expect(await commenter.hasReviewedCommit(7, 'zzz999')).toBe(false)
    expect(priorSpy).toHaveBeenCalledTimes(2)

    // Populate in-memory cache
    ;(commenter as any).reviewedCommits.add('cached1')
    expect(await commenter.hasReviewedCommit(7, 'cached1')).toBe(true)
    expect(priorSpy).toHaveBeenCalledTimes(2)
  })

  test('mapConfidence decouples proof certainty from severity level', () => {
    expect(mapConfidence('minor', undefined, undefined, undefined, true)).toBe('High')
    expect(mapConfidence('minor', undefined, undefined, 0.92, false)).toBe('High')
    expect(mapConfidence('critical', undefined, undefined, 0.4, false)).toBe('Low')
    expect(mapConfidence('major', undefined, undefined, 0.65, false)).toBe('Medium')
    expect(mapConfidence('minor', true, 'strong')).toBe('High')
    expect(mapConfidence('minor', false, 'failed')).toBe('Low')
  })

  test('High (100%) critical findings post inline (never misfiled in Low/Medium dropdown) and keep Critical severity', async () => {
    const inlineComments: any[] = []
    let submittedBody = ''
    const fakeOctokit = {
      pulls: {
        listReviews: async () => ({data: []}),
        createReview: async (args: any) => {
          inlineComments.push(...(args.comments || []))
          return {data: {id: 1}}
        },
        submitReview: async (args: any) => {
          submittedBody = args.body
          return {data: {}}
        }
      }
    }

    const commenter = new Commenter()
    const criticalCases = [
      {path: 'db/001.sql', title: 'Missing RLS on table', description: 'CREATE TABLE without enabling RLS.'},
      {path: 'db/002.sql', title: 'Destructive DROP TABLE', description: 'DROP TABLE legacy_audit removes data — should be guarded.'},
      {path: 'py/load.py', title: 'Unsafe yaml.Loader', description: 'Uses yaml.load(raw, Loader=yaml.Loader).'},
      {path: 'rs/frame.rs', title: 'Rust unwrap() panic', description: 'Calls unwrap() on untrusted input causing undefined behavior.'},
      {path: 'ts/hook.ts', title: 'Timing-unsafe HMAC', description: 'Uses == on HMAC signature instead of timingSafeEqual.'}
    ]

    for (let i = 0; i < criticalCases.length; i++) {
      const c = criticalCases[i]
      await commenter.bufferReviewComment(
        c.path,
        i + 1,
        i + 1,
        c.description,
        true,
        undefined,
        'strong',
        'line',
        undefined,
        {severity: 'critical', type: 'security', title: c.title, description: c.description, confidence: 1, deterministic: true}
      )
    }

    await als.run(
      {octokit: fakeOctokit, repo: {owner: 'o', repo: 'r'}} as any,
      async () => commenter.submitReview(42, 'sha123', 'Summary')
    )

    expect(inlineComments).toHaveLength(5)
    expect(inlineComments.every(c => c.body.includes('🔴 Critical'))).toBe(true)
    expect(submittedBody).not.toContain('Low/Medium Confidence Issues')
  })

  test('generateEliteAIPrompt does not extract prose word behavior from undefined behavior', () => {
    const prompt = generateEliteAIPrompt(
      'src/frame_decoder.rs',
      'decode',
      {},
      'security',
      'Unsafe pointer cast can cause undefined behavior in Rust.'
    )
    expect(prompt).not.toContain('undefined `behavior` reference')
  })

  test('keeps eval prose, secret leaks, and unwrap critical and syncs summary breakdown with final inline levels', async () => {
    let submittedBody = ''
    const inlineComments: any[] = []
    const fakeOctokit = {
      pulls: {
        listReviews: jest.fn().mockResolvedValue({data: []}),
        createReview: jest.fn().mockImplementation(async (args: any) => {
          submittedBody = args.body
          inlineComments.push(...(args.comments || []))
          return {data: {id: 100}}
        }),
        submitReview: jest.fn().mockImplementation(async (args: any) => {
          submittedBody = args.body
          return {data: {id: 100}}
        })
      }
    }
    const commenter = new Commenter()
    const items = [
      {path: 'py_r4/rule_engine.py', title: 'Arbitrary code execution via eval on policy expression', description: 'User-controlled policy string passed to eval.'},
      {path: 'rust_r4/src/packet_hdr.rs', title: 'Panics on untrusted header input via unwrap', description: 'Calling unwrap on malformed header bytes crashes the process.'},
      {path: 'src/audit_r4/webhookFetcher.ts', title: 'Hardcoded live secret fallback', description: 'Falls back to a hardcoded live API secret when env is missing.'},
      {path: 'src/audit_r4/webhookFetcher.ts', title: 'Full secret sent in outbound header', description: 'Attaches the raw secret sent in the outbound header.'}
    ]
    for (let i = 0; i < items.length; i++) {
      await commenter.bufferReviewComment(
        items[i].path,
        i + 1,
        i + 1,
        items[i].description,
        true,
        undefined,
        'strong',
        'line',
        undefined,
        {severity: 'critical', type: 'security', title: items[i].title, description: items[i].description, confidence: 0.95}
      )
    }
    await commenter.bufferReviewComment(
      'src/misc.ts',
      1,
      1,
      'Consider a clearer variable name for readability.',
      true,
      undefined,
      'strong',
      'line',
      undefined,
      {severity: 'major', type: 'logic', title: 'Missing rounding on fee calculation', description: 'Unrounded floating-point fee may drift by fractions of a cent — consider rounding.', confidence: 0.9}
    )

    // Deliberately pass a stale summary header to verify single-source-of-truth rewrite.
    const staleSummary = '### ⚠️ Issues detected: 5\n\n- Severity breakdown: 5 critical (stale)'
    await als.run(
      {octokit: fakeOctokit, repo: {owner: 'o', repo: 'r'}} as any,
      async () => commenter.submitReview(44, 'sha456', staleSummary)
    )

    expect(inlineComments.filter(c => c.body.includes('🔴 Critical'))).toHaveLength(4)
    expect(inlineComments.filter(c => c.body.includes('🟡 Minor'))).toHaveLength(1)
    expect(submittedBody).toContain('- Severity breakdown: 4 critical · 1 minor')
  })

  test('extractFunctionName and extractCodeContext ignore prose stop words', () => {
    const desc =
      'Check `rows`, `uid`, `string`, `services`, `builds`, `retrying`, `increase`, `it` and avoid mutating the original `into` inside `also`.'
    expect(extractFunctionName(desc)).toBe('')
    expect(extractCodeContext(desc).variableName).toBeUndefined()
    const prompt = generateEliteAIPrompt('src/service.ts', extractFunctionName(desc), extractCodeContext(desc), 'security', desc)
    expect(prompt).not.toContain('Return a new object instead of mutating input')
    expect(prompt).not.toContain("in 'rows'")
    expect(prompt).not.toContain("original 'into'")
  })
})
