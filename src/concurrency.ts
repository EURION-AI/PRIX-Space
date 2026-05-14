import pLimit from 'p-limit'

/**
 * GLOBAL CONCURRENCY QUEUES
 * Shared across all PR audits and chat replies to satisfy provider limits (like OpenRouter free tier).
 */

let aiLimitInstance: ReturnType<typeof pLimit> | null = null
let githubLimitInstance: ReturnType<typeof pLimit> | null = null

/**
 * Get or initialize the global AI concurrency limiter
 */
export function getAiLimit(limit: number = 1): ReturnType<typeof pLimit> {
  if (!aiLimitInstance) {
    aiLimitInstance = pLimit(limit)
    console.log(
      `[CONCURRENCY] Initialized global AI queue with limit: ${limit}`
    )
  }
  return aiLimitInstance
}

/**
 * Get or initialize the global GitHub concurrency limiter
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
