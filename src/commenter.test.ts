import {describe, expect, test} from '@jest/globals'
import {
  sanitizeText,
  startReviewTimer,
  getReviewDuration,
  Commenter
} from './commenter'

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
})
