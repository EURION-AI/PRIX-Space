/**
 * Pure helpers governing force-review deduplication and skip messaging.
 */

export function shouldSkipReviewedHead(
  priorReviews: string[],
  headSha: string,
  forceReview?: boolean
): boolean {
  if (forceReview) return false
  return priorReviews.includes(headSha)
}

export function formatSkippedReviewComment(skipReason?: string): string {
  const detail =
    skipReason?.trim() ||
    'No reviewable changes were found (or this commit was already reviewed).'
  return `ℹ️ **Force Review Skipped** — ${detail}`
}
