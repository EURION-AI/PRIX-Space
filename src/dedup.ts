/**
 * SEMANTIC ISSUE DEDUPLICATION
 * 
 * Prevents duplicate comments by hashing normalized issue signatures.
 * Uses semantic meaning, not just exact text matching.
 * 
 * NOTE: Current implementation uses simple word slicing. For production,
 * consider embedding-based similarity to handle paraphrasing (e.g.,
 * "object mutation" vs "shared reference mutation").
 */

/**
 * Simple string hash function (FNV-1a)
 */
function simpleHash(str: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

interface IssueSignature {
  normalizedPath: string
  normalizedType: string
  lineRange: string
  semanticHash: string
}

/**
 * Normalize file path for deduplication
 */
function normalizePath(path: string): string {
  return path
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/index\.(ts|tsx|js|jsx)$/, '')
}

/**
 * Normalize issue type for deduplication
 */
function normalizeType(type: string): string {
  const typeMap: Record<string, string> = {
    'mutation': 'mutation',
    'mutating': 'mutation',
    'mutate': 'mutation',
    'async': 'async',
    'race': 'async',
    'promise': 'async',
    'null-safety': 'null-safety',
    'null': 'null-safety',
    'undefined': 'null-safety',
    'security': 'security',
    'vulnerability': 'security',
    'performance': 'performance',
    'slow': 'performance',
    'syntax': 'syntax',
    'error': 'syntax',
    'bug': 'bug',
    'logic': 'bug'
  }
  
  const normalized = type.toLowerCase()
  return typeMap[normalized] || normalized
}

/**
 * Normalize line range for deduplication
 * Uses fuzzy matching (within 5 lines)
 */
function normalizeLineRange(start: number, end: number): string {
  // Round to nearest 5 for fuzzy matching
  const fuzzyStart = Math.floor(start / 5) * 5
  const fuzzyEnd = Math.ceil(end / 5) * 5
  return `${fuzzyStart}-${fuzzyEnd}`
}

/**
 * Extract semantic meaning from issue description
 * Returns a normalized string of key concepts
 */
function extractSemanticMeaning(description: string, type: string): string {
  // Remove weak phrases and normalize
  let normalized = description
    .toLowerCase()
    .replace(/\b(may|might|could|possibly|perhaps|seems|appears)\b/g, '')
    .replace(/\b(the|a|an|is|are|was|were|be|been|being)\b/g, '')
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  
  // Extract key terms (first 3 meaningful words)
  const words = normalized.split(' ').filter(w => w.length > 3)
  const keyTerms = words.slice(0, 5).join(' ')
  
  // Combine with type for semantic signature
  return `${type}:${keyTerms}`
}

/**
 * Generate semantic hash for an issue
 */
function generateSemanticHash(
  path: string,
  type: string,
  startLine: number,
  endLine: number,
  description: string
): string {
  const signature = {
    path: normalizePath(path),
    type: normalizeType(type),
    lineRange: normalizeLineRange(startLine, endLine),
    semantic: extractSemanticMeaning(description, type)
  }
  
  const signatureString = JSON.stringify(signature)
  return simpleHash(signatureString)
}

/**
 * Deduplication cache
 * Stores issue hashes to prevent duplicates
 */
class DedupCache {
  private cache: Map<string, { timestamp: number; issueHash: string }> = new Map()
  private readonly TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

  /**
   * Check if issue is a duplicate
   */
  isDuplicate(issueHash: string): boolean {
    const cached = this.cache.get(issueHash)
    if (!cached) return false
    
    // Check if expired
    if (Date.now() - cached.timestamp > this.TTL_MS) {
      this.cache.delete(issueHash)
      return false
    }
    
    return true
  }

  /**
   * Add issue to cache
   */
  add(issueHash: string): void {
    this.cache.set(issueHash, {
      timestamp: Date.now(),
      issueHash
    })
  }

  /**
   * Clear cache (call at start of new PR review)
   */
  clear(): void {
    this.cache.clear()
  }

  /**
   * Get cache size
   */
  size(): number {
    return this.cache.size
  }

  /**
   * Clean up expired entries
   */
  cleanup(): void {
    const now = Date.now()
    for (const [key, value] of this.cache.entries()) {
      if (now - value.timestamp > this.TTL_MS) {
        this.cache.delete(key)
      }
    }
  }
}

// Global dedup cache instance
const dedupCache = new DedupCache()

/**
 * Check if an issue is a duplicate based on semantic signature
 */
export function isDuplicateIssue(
  path: string,
  type: string,
  startLine: number,
  endLine: number,
  description: string
): boolean {
  const hash = generateSemanticHash(path, type, startLine, endLine, description)
  return dedupCache.isDuplicate(hash)
}

/**
 * Register an issue to prevent future duplicates
 */
export function registerIssue(
  path: string,
  type: string,
  startLine: number,
  endLine: number,
  description: string
): void {
  const hash = generateSemanticHash(path, type, startLine, endLine, description)
  dedupCache.add(hash)
}

/**
 * Clear dedup cache (call at start of new PR review)
 */
export function clearDedupCache(): void {
  dedupCache.clear()
}

/**
 * Get dedup cache statistics
 */
export function getDedupStats(): { size: number } {
  return { size: dedupCache.size() }
}

/**
 * Clean up expired dedup entries
 */
export function cleanupDedupCache(): void {
  dedupCache.cleanup()
}
