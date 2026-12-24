function simpleHash(str: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function normalizePath(path: string): string {
  return path
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/index\.(ts|tsx|js|jsx)$/, '')
}

function normalizeType(type: string): string {
  const typeMap: Record<string, string> = {
    mutation: 'mutation',
    mutating: 'mutation',
    mutate: 'mutation',
    async: 'async',
    race: 'async',
    promise: 'async',
    'null-safety': 'null-safety',
    null: 'null-safety',
    undefined: 'null-safety',
    security: 'security',
    vulnerability: 'security',
    performance: 'performance',
    slow: 'performance',
    syntax: 'syntax',
    error: 'syntax',
    bug: 'bug',
    logic: 'bug'
  }
  return typeMap[type.toLowerCase()] || type.toLowerCase()
}

function normalizeLineRange(start: number, end: number): string {
  return `${Math.floor(start / 5) * 5}-${Math.ceil(end / 5) * 5}`
}

function normalizeForDedup(description: string): string {
  return description
    .toLowerCase()
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Includes normalized file path so identical issue patterns in DIFFERENT files
 * are never falsely suppressed as duplicates.
 */
function extractSemanticKey(
  path: string,
  description: string,
  type: string
): string {
  const normalized = description
    .toLowerCase()
    .replace(
      /\b(may|might|could|possible|possibly|perhaps|maybe|seems|appears|probably|usually|generally|mostly|sometimes|often)\b/g,
      ''
    )
    .replace(
      /\b(the|a|an|is|are|was|were|be|been|being|there|this|that|these|those|in|on|at|for|with|by|from|to|of|it|its|their|them|they|not|will|would|should|can|could|have|has|had|what|which|who|when|where|how|also|very|just|some|any|each|every|both|such)\b/g,
      ''
    )
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const words = normalized.split(' ').filter(w => w.length > 3)
  const keyTerms = words.slice(0, 5).join(' ')
  return `${normalizePath(path)}:${normalizeType(type)}:${keyTerms}`
}

function generateSemanticHash(
  path: string,
  type: string,
  startLine: number,
  endLine: number,
  description: string
): string {
  const sig = JSON.stringify({
    path: normalizePath(path),
    type: normalizeType(type),
    range: normalizeLineRange(startLine, endLine),
    key: normalizeForDedup(description)
  })
  return simpleHash(sig)
}

/**
 * Scoped per-PR dedup cache to prevent concurrent PRs from wiping each other's state.
 */
export class DedupCache {
  private store = new Map<string, string>()

  async isDuplicate(key: string): Promise<boolean> {
    return this.store.has(`dedup:${key}`)
  }

  async add(key: string): Promise<void> {
    this.store.set(`dedup:${key}`, '1')
  }

  async clear(): Promise<void> {
    this.store.clear()
  }

  async size(): Promise<number> {
    return this.store.size
  }

  async cleanup(): Promise<void> {
    this.store.clear()
  }

  async isDuplicateIssue(
    path: string,
    type: string,
    startLine: number,
    endLine: number,
    description: string
  ): Promise<boolean> {
    const hash = generateSemanticHash(path, type, startLine, endLine, description)
    if (await this.isDuplicate(hash)) return true

    const semKey = simpleHash(extractSemanticKey(path, description, type))
    if (await this.isDuplicate(`semantic:${semKey}`)) return true

    return false
  }

  async registerIssue(
    path: string,
    type: string,
    startLine: number,
    endLine: number,
    description: string
  ): Promise<void> {
    const hash = generateSemanticHash(path, type, startLine, endLine, description)
    await this.add(hash)
    await this.add(
      `semantic:${simpleHash(extractSemanticKey(path, description, type))}`
    )
  }
}

export function createDedupCache(): DedupCache {
  return new DedupCache()
}

// Default module-level cache retained for single-PR helpers and unit tests
const dedupCache = new DedupCache()

export async function isDuplicateIssue(
  path: string,
  type: string,
  startLine: number,
  endLine: number,
  description: string
): Promise<boolean> {
  return dedupCache.isDuplicateIssue(path, type, startLine, endLine, description)
}

export async function registerIssue(
  path: string,
  type: string,
  startLine: number,
  endLine: number,
  description: string
): Promise<void> {
  return dedupCache.registerIssue(path, type, startLine, endLine, description)
}

export async function clearDedupCache(): Promise<void> {
  await dedupCache.clear()
}

export async function getDedupStats(): Promise<{size: number}> {
  return {size: await dedupCache.size()}
}

export async function cleanupDedupCache(): Promise<void> {
  await dedupCache.cleanup()
}
