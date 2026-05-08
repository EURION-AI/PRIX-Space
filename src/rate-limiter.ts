/**
 * SIMPLE IN-MEMORY RATE LIMITER
 *
 * Basic protection against abuse, spam PRs, webhook storms.
 * Uses simple in-memory Map only - no Redis or distributed systems.
 */

interface RateLimitEntry {
  count: number
  timestamp: number
}

class SimpleRateLimiter {
  private limits: Map<string, RateLimitEntry> = new Map()
  private readonly TTL_MS = 60 * 60 * 1000 // 1 hour

  check(key: string, limit: number): boolean {
    const now = Date.now()
    const entry = this.limits.get(key)

    if (!entry || now - entry.timestamp > this.TTL_MS) {
      this.limits.set(key, { count: 1, timestamp: now })
      return true
    }

    if (entry.count < limit) {
      entry.count++
      return true
    }

    return false
  }

  reset(key: string): void {
    this.limits.delete(key)
  }

  cleanup(): void {
    const now = Date.now()
    for (const [key, entry] of this.limits.entries()) {
      if (now - entry.timestamp > this.TTL_MS) {
        this.limits.delete(key)
      }
    }
  }

  getCount(key: string): number {
    const entry = this.limits.get(key)
    if (!entry || Date.now() - entry.timestamp > this.TTL_MS) {
      return 0
    }
    return entry.count
  }
}

const rateLimiter = new SimpleRateLimiter()

export function checkRateLimit(key: string, limit: number): boolean {
  return rateLimiter.check(key, limit)
}

export function resetRateLimit(key: string): void {
  rateLimiter.reset(key)
}

export function cleanupRateLimits(): void {
  rateLimiter.cleanup()
}

export function getRateLimitCount(key: string): number {
  return rateLimiter.getCount(key)
}

export function generateRateLimitKey(user?: string, repo?: string, pr?: number): string {
  const parts = []
  if (user) parts.push(`user:${user}`)
  if (repo) parts.push(`repo:${repo}`)
  if (pr) parts.push(`pr:${pr}`)
  parts.push(`hour:${new Date().toISOString().slice(0, 13)}`)
  return parts.join(':')
}
