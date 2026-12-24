import pLimit from 'p-limit'

/**
 * PRIX CONCURRENCY QUEUES
 *
 * Separate limiters for outer PR jobs and inner LLM calls to prevent
 * re-entrant p-limit deadlocks when concurrent PRs hit max capacity.
 */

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
    prLimitInstance = pLimit(limit)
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
    aiLimitInstance = pLimit(limit)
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
    githubLimitInstance = pLimit(limit)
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
