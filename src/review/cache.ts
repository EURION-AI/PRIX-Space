/**
 * PRIX Review Cache & Diff-Skip Utilities
 *
 * Pure, bounded TTL caches and fast comment/whitespace diff skipping extracted
 * from the review monolith for clarity and unit testing.
 */

const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_CACHE_ENTRIES = 1000

const failedFixCache = new Map<string, number>()
const responseCache = new Map<string, {response: string; timestamp: number}>()
const validationCache = new Map<
  string,
  {valid: boolean; error?: string; timestamp: number}
>()

export function hashString(str: string): string {
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash = hash & hash
  }
  return Math.abs(hash).toString(36)
}

export function getFixCacheKey(
  filename: string,
  startLine: number,
  endLine: number,
  remedy: string
): string {
  return `${filename}:${startLine}-${endLine}:${hashString(remedy)}`
}

/**
 * Returns true if a unified diff touches ONLY comments and/or whitespace.
 */
export function shouldSkipDiff(diff: string): boolean {
  const lines = diff.split('\n')

  for (const line of lines) {
    if (!line.startsWith('+') && !line.startsWith('-')) continue
    if (line.startsWith('+++') || line.startsWith('---')) continue

    const content = line.slice(1).trim()
    if (content === '') continue

    const isJustComment =
      /^\/\/.*/.test(content) ||
      /^\/\*.*/.test(content) ||
      /^\*.*/.test(content)

    if (!isJustComment) {
      return false
    }
  }

  return true
}

export function getCachedResponse(cacheKey: string): string | null {
  const cached = responseCache.get(cacheKey)
  if (!cached) return null
  if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
    responseCache.delete(cacheKey)
    return null
  }
  return cached.response
}

export function setCachedResponse(cacheKey: string, response: string): void {
  responseCache.set(cacheKey, {response, timestamp: Date.now()})

  if (responseCache.size > MAX_CACHE_ENTRIES) {
    const now = Date.now()
    for (const [key, entry] of responseCache.entries()) {
      if (now - entry.timestamp > CACHE_TTL_MS / 2) {
        responseCache.delete(key)
      }
    }
  }
}

export function getCachedValidation(
  cacheKey: string
): {valid: boolean; error?: string} | null {
  const cached = validationCache.get(cacheKey)
  if (!cached) return null
  if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
    validationCache.delete(cacheKey)
    return null
  }
  return {valid: cached.valid, error: cached.error}
}

export function setCachedValidation(
  cacheKey: string,
  valid: boolean,
  error?: string
): void {
  validationCache.set(cacheKey, {valid, error, timestamp: Date.now()})
}

export function evictExpiredCache(): void {
  const now = Date.now()
  for (const [key, timestamp] of failedFixCache.entries()) {
    if (now - timestamp > CACHE_TTL_MS) {
      failedFixCache.delete(key)
    }
  }
}

export function clearFailedFixCache(): void {
  failedFixCache.clear()
}

export function markFailedFix(cacheKey: string): void {
  failedFixCache.set(cacheKey, Date.now())
}

export function hasFailedFix(cacheKey: string): boolean {
  const ts = failedFixCache.get(cacheKey)
  if (ts === undefined) return false
  if (Date.now() - ts > CACHE_TTL_MS) {
    failedFixCache.delete(cacheKey)
    return false
  }
  return true
}
