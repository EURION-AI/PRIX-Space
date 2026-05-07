/**
 * HARD RATE LIMITING
 * 
 * Prevents token abuse, spam reviews, and intentional burn attacks.
 * Enforces per-user, per-repo, per-hour, and per-PR limits.
 */

interface RateLimitConfig {
  maxReviewsPerHour: number
  maxReviewsPerPR: number
  maxTokensPerHour: number
  maxCommentsPerUser: number
}

interface UsageRecord {
  count: number
  tokens: number
  timestamp: number
  resetTime: number
}

/**
 * Default rate limit configuration
 */
const DEFAULT_LIMITS: RateLimitConfig = {
  maxReviewsPerHour: 50,
  maxReviewsPerPR: 20,
  maxTokensPerHour: 1000000, // 1M tokens/hour
  maxCommentsPerUser: 100
}

/**
 * Rate limiter implementation
 */
class RateLimiter {
  private userLimits: Map<string, UsageRecord> = new Map()
  private repoLimits: Map<string, UsageRecord> = new Map()
  private prLimits: Map<string, UsageRecord> = new Map()
  private config: RateLimitConfig
  private readonly HOUR_MS = 60 * 60 * 1000

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.config = { ...DEFAULT_LIMITS, ...config }
  }

  /**
   * Check if user is rate limited
   */
  checkUserLimit(userId: string, tokens: number = 0): { allowed: boolean; reason?: string } {
    const record = this.userLimits.get(userId)
    const now = Date.now()

    if (!record || now > record.resetTime) {
      // Reset or create new record
      this.userLimits.set(userId, {
        count: 1,
        tokens,
        timestamp: now,
        resetTime: now + this.HOUR_MS
      })
      return { allowed: true }
    }

    // Check limits
    if (record.count >= this.config.maxReviewsPerHour) {
      return { 
        allowed: false, 
        reason: `User rate limit exceeded: ${record.count}/${this.config.maxReviewsPerHour} reviews per hour` 
      }
    }

    if (record.tokens + tokens > this.config.maxTokensPerHour) {
      return { 
        allowed: false, 
        reason: `Token limit exceeded: ${(record.tokens + tokens) / 1000000}M/${this.config.maxTokensPerHour / 1000000}M tokens per hour` 
      }
    }

    // Update record
    record.count++
    record.tokens += tokens
    this.userLimits.set(userId, record)

    return { allowed: true }
  }

  /**
   * Check if repo is rate limited
   */
  checkRepoLimit(repoId: string): { allowed: boolean; reason?: string } {
    const record = this.repoLimits.get(repoId)
    const now = Date.now()

    if (!record || now > record.resetTime) {
      this.repoLimits.set(repoId, {
        count: 1,
        tokens: 0,
        timestamp: now,
        resetTime: now + this.HOUR_MS
      })
      return { allowed: true }
    }

    if (record.count >= this.config.maxReviewsPerHour) {
      return { 
        allowed: false, 
        reason: `Repo rate limit exceeded: ${record.count}/${this.config.maxReviewsPerHour} reviews per hour` 
      }
    }

    record.count++
    this.repoLimits.set(repoId, record)

    return { allowed: true }
  }

  /**
   * Check if PR is rate limited
   */
  checkPRLimit(prId: string): { allowed: boolean; reason?: string } {
    const record = this.prLimits.get(prId)
    const now = Date.now()

    if (!record || now > record.resetTime) {
      this.prLimits.set(prId, {
        count: 1,
        tokens: 0,
        timestamp: now,
        resetTime: now + this.HOUR_MS
      })
      return { allowed: true }
    }

    if (record.count >= this.config.maxReviewsPerPR) {
      return { 
        allowed: false, 
        reason: `PR review limit exceeded: ${record.count}/${this.config.maxReviewsPerPR} reviews per PR` 
      }
    }

    record.count++
    this.prLimits.set(prId, record)

    return { allowed: true }
  }

  /**
   * Check all limits for a review request
   */
  checkLimits(userId: string, repoId: string, prId: string, tokens: number = 0): { allowed: boolean; reason?: string } {
    // Check user limit first
    const userCheck = this.checkUserLimit(userId, tokens)
    if (!userCheck.allowed) return userCheck

    // Check repo limit
    const repoCheck = this.checkRepoLimit(repoId)
    if (!repoCheck.allowed) return repoCheck

    // Check PR limit
    const prCheck = this.checkPRLimit(prId)
    if (!prCheck.allowed) return prCheck

    return { allowed: true }
  }

  /**
   * Get usage statistics
   */
  getStats(userId: string, repoId: string, prId: string): {
    user: UsageRecord | null
    repo: UsageRecord | null
    pr: UsageRecord | null
  } {
    return {
      user: this.userLimits.get(userId) || null,
      repo: this.repoLimits.get(repoId) || null,
      pr: this.prLimits.get(prId) || null
    }
  }

  /**
   * Clear expired records
   */
  cleanup(): void {
    const now = Date.now()

    for (const [key, record] of this.userLimits.entries()) {
      if (now > record.resetTime) {
        this.userLimits.delete(key)
      }
    }

    for (const [key, record] of this.repoLimits.entries()) {
      if (now > record.resetTime) {
        this.repoLimits.delete(key)
      }
    }

    for (const [key, record] of this.prLimits.entries()) {
      if (now > record.resetTime) {
        this.prLimits.delete(key)
      }
    }
  }

  /**
   * Clear all limits (for testing)
   */
  clear(): void {
    this.userLimits.clear()
    this.repoLimits.clear()
    this.prLimits.clear()
  }

  /**
   * Update configuration
   */
  updateConfig(config: Partial<RateLimitConfig>): void {
    this.config = { ...this.config, ...config }
  }
}

// Global rate limiter instance
const rateLimiter = new RateLimiter()

/**
 * Check if a review request is allowed
 */
export function checkRateLimits(
  userId: string,
  repoId: string,
  prId: string,
  tokens: number = 0
): { allowed: boolean; reason?: string } {
  return rateLimiter.checkLimits(userId, repoId, prId, tokens)
}

/**
 * Get rate limit statistics
 */
export function getRateLimitStats(
  userId: string,
  repoId: string,
  prId: string
): { user: UsageRecord | null; repo: UsageRecord | null; pr: UsageRecord | null } {
  return rateLimiter.getStats(userId, repoId, prId)
}

/**
 * Clear expired rate limit records
 */
export function cleanupRateLimits(): void {
  rateLimiter.cleanup()
}

/**
 * Update rate limit configuration
 */
export function updateRateLimitConfig(config: Partial<RateLimitConfig>): void {
  rateLimiter.updateConfig(config)
}
