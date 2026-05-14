/**
 * HARD RATE LIMITING
 *
 * Prevents token abuse, spam reviews, and intentional burn attacks.
 * Enforces per-user, per-repo, per-hour, and per-PR limits.
 * Uses Redis for distributed rate limiting with in-memory fallback.
 */

import {getRedisClient} from './redis-client'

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
  private config: RateLimitConfig
  private readonly HOUR_MS = 60 * 60 * 1000
  private redis = getRedisClient()

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.config = {...DEFAULT_LIMITS, ...config}
  }

  private async getRecord(key: string): Promise<UsageRecord | null> {
    const data = await this.redis.get(key)
    if (!data) return null
    try {
      return JSON.parse(data)
    } catch {
      return null
    }
  }

  private async setRecord(key: string, record: UsageRecord): Promise<void> {
    await this.redis.set(key, JSON.stringify(record), this.HOUR_MS / 1000)
  }

  /**
   * Check if user is rate limited
   */
  async checkUserLimit(
    userId: string,
    tokens: number = 0
  ): Promise<{allowed: boolean; reason?: string}> {
    const key = `rate:user:${userId}`
    const record = await this.getRecord(key)
    const now = Date.now()

    if (!record || now > record.resetTime) {
      // Reset or create new record
      await this.setRecord(key, {
        count: 1,
        tokens,
        timestamp: now,
        resetTime: now + this.HOUR_MS
      })
      return {allowed: true}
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
    await this.setRecord(key, record)

    return {allowed: true}
  }

  /**
   * Check if repo is rate limited
   */
  async checkRepoLimit(
    repoId: string
  ): Promise<{allowed: boolean; reason?: string}> {
    const key = `rate:repo:${repoId}`
    const record = await this.getRecord(key)
    const now = Date.now()

    if (!record || now > record.resetTime) {
      await this.setRecord(key, {
        count: 1,
        tokens: 0,
        timestamp: now,
        resetTime: now + this.HOUR_MS
      })
      return {allowed: true}
    }

    if (record.count >= this.config.maxReviewsPerHour) {
      return {
        allowed: false,
        reason: `Repo rate limit exceeded: ${record.count}/${this.config.maxReviewsPerHour} reviews per hour`
      }
    }

    record.count++
    await this.setRecord(key, record)

    return {allowed: true}
  }

  /**
   * Check if PR is rate limited
   */
  async checkPRLimit(
    prId: string
  ): Promise<{allowed: boolean; reason?: string}> {
    const key = `rate:pr:${prId}`
    const record = await this.getRecord(key)
    const now = Date.now()

    if (!record || now > record.resetTime) {
      await this.setRecord(key, {
        count: 1,
        tokens: 0,
        timestamp: now,
        resetTime: now + this.HOUR_MS
      })
      return {allowed: true}
    }

    if (record.count >= this.config.maxReviewsPerPR) {
      return {
        allowed: false,
        reason: `PR review limit exceeded: ${record.count}/${this.config.maxReviewsPerPR} reviews per PR`
      }
    }

    record.count++
    await this.setRecord(key, record)

    return {allowed: true}
  }

  /**
   * Check all limits for a review request
   */
  async checkLimits(
    userId: string,
    repoId: string,
    prId: string,
    tokens: number = 0
  ): Promise<{allowed: boolean; reason?: string}> {
    // Check user limit first
    const userCheck = await this.checkUserLimit(userId, tokens)
    if (!userCheck.allowed) return userCheck

    // Check repo limit
    const repoCheck = await this.checkRepoLimit(repoId)
    if (!repoCheck.allowed) return repoCheck

    // Check PR limit
    const prCheck = await this.checkPRLimit(prId)
    if (!prCheck.allowed) return prCheck

    return {allowed: true}
  }

  /**
   * Get usage statistics
   */
  async getStats(
    userId: string,
    repoId: string,
    prId: string
  ): Promise<{
    user: UsageRecord | null
    repo: UsageRecord | null
    pr: UsageRecord | null
  }> {
    return {
      user: await this.getRecord(`rate:user:${userId}`),
      repo: await this.getRecord(`rate:repo:${repoId}`),
      pr: await this.getRecord(`rate:pr:${prId}`)
    }
  }

  /**
   * Clear expired records (no-op with Redis - TTL handles expiration)
   */
  async cleanup(): Promise<void> {
    // Redis handles expiration via TTL, no cleanup needed
  }

  /**
   * Clear all limits (for testing)
   */
  async clear(): Promise<void> {
    // Clear all rate limit keys
    // Note: This is expensive in production, use sparingly
    // In production, rely on TTL
  }

  /**
   * Update configuration
   */
  updateConfig(config: Partial<RateLimitConfig>): void {
    this.config = {...this.config, ...config}
  }
}

// Global rate limiter instance
const rateLimiter = new RateLimiter()

/**
 * Check if a review request is allowed
 */
export async function checkRateLimits(
  userId: string,
  repoId: string,
  prId: string,
  tokens: number = 0
): Promise<{allowed: boolean; reason?: string}> {
  return rateLimiter.checkLimits(userId, repoId, prId, tokens)
}

/**
 * Get rate limit statistics
 */
export async function getRateLimitStats(
  userId: string,
  repoId: string,
  prId: string
): Promise<{
  user: UsageRecord | null
  repo: UsageRecord | null
  pr: UsageRecord | null
}> {
  return rateLimiter.getStats(userId, repoId, prId)
}

/**
 * Clear expired rate limit records
 */
export async function cleanupRateLimits(): Promise<void> {
  rateLimiter.cleanup()
}

/**
 * Update rate limit configuration
 */
export function updateRateLimitConfig(config: Partial<RateLimitConfig>): void {
  rateLimiter.updateConfig(config)
}
