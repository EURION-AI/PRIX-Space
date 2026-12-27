import {cleanupRateLimits} from '../rate-limiter'
import {Bot} from '../bot'

export const CACHE_TTL_MS = 24 * 60 * 60 * 1000
export const SMALL_DIFF_THRESHOLD_LINES = 5

export const failedFixCache = new Map<string, number>()

export const validationCache = new Map<
  string,
  {valid: boolean; error?: string; timestamp: number}
>()

export const shouldSkipDiff = (diff: string): boolean => {
  for (const line of diff.split('\n')) {
    if (!line.startsWith('+') && !line.startsWith('-')) continue
    const content = line.slice(1).trim()
    if (content === '') continue
    const isJustComment =
      /^\/\/.*/.test(content) ||
      /^\/\*.*/.test(content) ||
      /^\*.*/.test(content)
    if (!isJustComment) return false
  }
  return true
}

export const getCachedValidation = (
  cacheKey: string
): {valid: boolean; error?: string} | null => {
  const cached = validationCache.get(cacheKey)
  if (!cached) return null
  if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
    validationCache.delete(cacheKey)
    return null
  }
  return {valid: cached.valid, error: cached.error}
}

export const setCachedValidation = (
  cacheKey: string,
  valid: boolean,
  error?: string
): void => {
  validationCache.set(cacheKey, {valid, error, timestamp: Date.now()})
}

export const clearAllCaches = async (): Promise<void> => {
  failedFixCache.clear()
  await cleanupRateLimits()
}

export const selectBotForDiff = (
  lightBot: Bot,
  heavyBot: Bot,
  patches: Array<[number, number, string]>
): {bot: Bot; reason: string} => {
  const totalLines = patches.reduce(
    (sum, [, , content]) => sum + content.split('\n').length,
    0
  )
  if (totalLines <= SMALL_DIFF_THRESHOLD_LINES) {
    return {bot: lightBot, reason: 'small_diff'}
  }
  return {bot: heavyBot, reason: 'normal_diff'}
}

export const hashString = (str: string): string => {
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i)
    hash = hash & hash
  }
  return Math.abs(hash).toString(36)
}

export const getFixCacheKey = (
  filename: string,
  startLine: number,
  endLine: number,
  remedy: string
): string => `${filename}:${startLine}-${endLine}:${hashString(remedy)}`

export const evictExpiredCache = (): void => {
  const now = Date.now()
  for (const [key, timestamp] of failedFixCache.entries()) {
    if (now - timestamp > CACHE_TTL_MS) {
      failedFixCache.delete(key)
    }
  }
}
