"use strict";
/**
 * HARD RATE LIMITING
 *
 * Prevents token abuse, spam reviews, and intentional burn attacks.
 * Enforces per-user, per-repo, per-hour, and per-PR limits.
 * Uses in-memory storage (suitable for single-instance serverless).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.checkRateLimits = checkRateLimits;
exports.getRateLimitStats = getRateLimitStats;
exports.cleanupRateLimits = cleanupRateLimits;
exports.updateRateLimitConfig = updateRateLimitConfig;
/**
 * Default rate limit configuration
 */
const DEFAULT_LIMITS = {
    maxReviewsPerHour: 50,
    maxReviewsPerPR: 20,
    maxTokensPerHour: 1000000, // 1M tokens/hour
    maxCommentsPerUser: 100
};
/**
 * Rate limiter implementation
 */
class RateLimiter {
    config;
    HOUR_MS = 60 * 60 * 1000;
    store = new Map();
    constructor(config = {}) {
        this.config = { ...DEFAULT_LIMITS, ...config };
    }
    async getRecord(key) {
        const data = this.store.get(key);
        if (!data)
            return null;
        try {
            return JSON.parse(data);
        }
        catch {
            return null;
        }
    }
    async setRecord(key, record) {
        this.store.set(key, JSON.stringify(record));
    }
    /**
     * Check if user is rate limited
     */
    async checkUserLimit(userId, tokens = 0) {
        const key = `rate:user:${userId}`;
        const record = await this.getRecord(key);
        const now = Date.now();
        if (!record || now > record.resetTime) {
            // Reset or create new record
            await this.setRecord(key, {
                count: 1,
                tokens,
                timestamp: now,
                resetTime: now + this.HOUR_MS
            });
            return { allowed: true };
        }
        // Check limits
        if (record.count >= this.config.maxReviewsPerHour) {
            return {
                allowed: false,
                reason: `User rate limit exceeded: ${record.count}/${this.config.maxReviewsPerHour} reviews per hour`
            };
        }
        if (record.tokens + tokens > this.config.maxTokensPerHour) {
            return {
                allowed: false,
                reason: `Token limit exceeded: ${(record.tokens + tokens) / 1000000}M/${this.config.maxTokensPerHour / 1000000}M tokens per hour`
            };
        }
        // Update record
        record.count++;
        record.tokens += tokens;
        await this.setRecord(key, record);
        return { allowed: true };
    }
    /**
     * Check if repo is rate limited
     */
    async checkRepoLimit(repoId) {
        const key = `rate:repo:${repoId}`;
        const record = await this.getRecord(key);
        const now = Date.now();
        if (!record || now > record.resetTime) {
            await this.setRecord(key, {
                count: 1,
                tokens: 0,
                timestamp: now,
                resetTime: now + this.HOUR_MS
            });
            return { allowed: true };
        }
        if (record.count >= this.config.maxReviewsPerHour) {
            return {
                allowed: false,
                reason: `Repo rate limit exceeded: ${record.count}/${this.config.maxReviewsPerHour} reviews per hour`
            };
        }
        record.count++;
        await this.setRecord(key, record);
        return { allowed: true };
    }
    /**
     * Check if PR is rate limited
     */
    async checkPRLimit(prId) {
        const key = `rate:pr:${prId}`;
        const record = await this.getRecord(key);
        const now = Date.now();
        if (!record || now > record.resetTime) {
            await this.setRecord(key, {
                count: 1,
                tokens: 0,
                timestamp: now,
                resetTime: now + this.HOUR_MS
            });
            return { allowed: true };
        }
        if (record.count >= this.config.maxReviewsPerPR) {
            return {
                allowed: false,
                reason: `PR review limit exceeded: ${record.count}/${this.config.maxReviewsPerPR} reviews per PR`
            };
        }
        record.count++;
        await this.setRecord(key, record);
        return { allowed: true };
    }
    /**
     * Check all limits for a review request
     */
    async checkLimits(userId, repoId, prId, tokens = 0) {
        // Check user limit first
        const userCheck = await this.checkUserLimit(userId, tokens);
        if (!userCheck.allowed)
            return userCheck;
        // Check repo limit
        const repoCheck = await this.checkRepoLimit(repoId);
        if (!repoCheck.allowed)
            return repoCheck;
        // Check PR limit
        const prCheck = await this.checkPRLimit(prId);
        if (!prCheck.allowed)
            return prCheck;
        return { allowed: true };
    }
    /**
     * Get usage statistics
     */
    async getStats(userId, repoId, prId) {
        return {
            user: await this.getRecord(`rate:user:${userId}`),
            repo: await this.getRecord(`rate:repo:${repoId}`),
            pr: await this.getRecord(`rate:pr:${prId}`)
        };
    }
    /**
     * Clear expired records
     */
    async cleanup() {
        const now = Date.now();
        for (const [key, value] of this.store) {
            try {
                const record = JSON.parse(value);
                if (now > record.resetTime) {
                    this.store.delete(key);
                }
            }
            catch {
                this.store.delete(key);
            }
        }
    }
    /**
     * Clear all limits (for testing)
     */
    async clear() {
        this.store.clear();
    }
    /**
     * Update configuration
     */
    updateConfig(config) {
        this.config = { ...this.config, ...config };
    }
}
// Global rate limiter instance
const rateLimiter = new RateLimiter();
/**
 * Check if a review request is allowed
 */
async function checkRateLimits(userId, repoId, prId, tokens = 0) {
    return rateLimiter.checkLimits(userId, repoId, prId, tokens);
}
/**
 * Get rate limit statistics
 */
async function getRateLimitStats(userId, repoId, prId) {
    return rateLimiter.getStats(userId, repoId, prId);
}
/**
 * Clear expired rate limit records
 */
async function cleanupRateLimits() {
    rateLimiter.cleanup();
}
/**
 * Update rate limit configuration
 */
function updateRateLimitConfig(config) {
    rateLimiter.updateConfig(config);
}
//# sourceMappingURL=rate-limiter.js.map