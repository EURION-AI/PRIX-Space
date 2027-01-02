import {AsyncResource} from 'async_hooks'
import pLimit from 'p-limit'

/**
 * PRIX CONCURRENCY QUEUES
 *
 * Separate limiters for outer PR jobs and inner LLM calls to prevent
 * re-entrant p-limit deadlocks when concurrent PRs hit max capacity.
 *
 * Each limiter binds queued callbacks to the caller's AsyncResource so
 * p-limit's internal FIFO dequeue never leaks one PR's AsyncLocalStorage
 * context (and billing meter) into a concurrently queued PR.
 */

function wrapWithAsyncContext(
  raw: ReturnType<typeof pLimit>
): ReturnType<typeof pLimit> {
  const bound = ((fn: (...args: any[]) => unknown, ...args: any[]) =>
    raw(AsyncResource.bind(() => fn(...args)))) as ReturnType<typeof pLimit>
  Object.defineProperties(bound, {
    activeCount: {get: () => raw.activeCount},
    pendingCount: {get: () => raw.pendingCount},
    clearQueue: {value: () => raw.clearQueue()}
  })
  return bound
}

let prLimitInstance: ReturnType<typeof pLimit> | null = null
let aiLimitInstance: ReturnType<typeof pLimit> | null = null
let githubLimitInstance: ReturnType<typeof pLimit> | null = null

const DEFAULT_PR_LIMIT = 4
const DEFAULT_AI_LIMIT = 6
let aiLimitHits = 0

/**
 * Outer PR-level concurrency limiter (never used inside per-file LLM calls).
 */
export function getPrLimit(
  limit: number = DEFAULT_PR_LIMIT
): ReturnType<typeof pLimit> {
  if (!prLimitInstance) {
    prLimitInstance = wrapWithAsyncContext(pLimit(limit))
    console.log(
      `[CONCURRENCY] Initialized global PR queue with limit: ${limit}`
    )
  }
  return prLimitInstance
}

/**
 * Inner AI-call concurrency limiter (used strictly around LLM HTTP requests).
 */
export function getAiLimit(
  limit: number = DEFAULT_AI_LIMIT
): ReturnType<typeof pLimit> {
  if (!aiLimitInstance) {
    aiLimitInstance = wrapWithAsyncContext(pLimit(limit))
    console.log(
      `[CONCURRENCY] Initialized global AI queue with limit: ${limit}`
    )
  }
  return aiLimitInstance
}

export function getAiLimitHits(): number {
  return aiLimitHits
}

export function incrementAiLimitHit(): void {
  aiLimitHits++
  console.log(`[CONCURRENCY] AI concurrency limit hit (total: ${aiLimitHits})`)
}

/**
 * Global GitHub API concurrency limiter.
 */
export function getGithubLimit(limit: number = 20): ReturnType<typeof pLimit> {
  if (!githubLimitInstance) {
    githubLimitInstance = wrapWithAsyncContext(pLimit(limit))
    console.log(
      `[CONCURRENCY] Initialized global GitHub queue with limit: ${limit}`
    )
  }
  return githubLimitInstance
}

/**
 * Reset limiters (primarily for unit tests).
 */
export function resetConcurrencyLimits(): void {
  prLimitInstance = null
  aiLimitInstance = null
  githubLimitInstance = null
  aiLimitHits = 0
}
