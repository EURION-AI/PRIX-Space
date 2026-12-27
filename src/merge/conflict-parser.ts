import * as path from 'path'
import type {
  ConflictHunk,
  HunkResolution,
  ResolutionConfidence,
  TargetMode
} from './types'

const CONTEXT_LINES = 12

const LOCKFILE_HINTS: Record<string, string> = {
  'package-lock.json': 'npm install',
  'pnpm-lock.yaml': 'pnpm install',
  'yarn.lock': 'yarn install',
  'bun.lock': 'bun install',
  'bun.lockb': 'bun install',
  'cargo.lock': 'cargo check',
  'poetry.lock': 'poetry lock --no-update',
  'composer.lock': 'composer update --lock',
  'go.sum': 'go mod tidy',
  'gemfile.lock': 'bundle install',
  'uv.lock': 'uv lock',
  'pipfile.lock': 'pipenv lock'
}

const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /(^|\/)(auth|security|crypto|session|oauth|permission|rbac|acl)(\/|\.|$)/i,
  /(^|\/)(billing|payment|stripe|razorpay|paypal|checkout|ledger|subscription|webhook)(\/|\.|$)/i,
  /(^|\/)(migrations?|schema|prisma)(\/|\.|$)/i,
  /^\.github\/workflows\//i,
  /(^|\/)\.env/i,
  /dockerfile$/i
]

const CONFLICT_MARKER_LINE_RE = /^(<{7}(?: |$)|\x7c{7}(?: |$)|={7}\r?$|>{7}(?: |$))/m

export function hasConflictMarkers(content: string): boolean {
  return CONFLICT_MARKER_LINE_RE.test(content)
}

export function isLockfile(filePath: string): boolean {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase()
  return Object.prototype.hasOwnProperty.call(LOCKFILE_HINTS, base)
}

export function getLockfileRegenHint(filePath: string): string | null {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase()
  return LOCKFILE_HINTS[base] || null
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192)
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export function isSensitivePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return SENSITIVE_PATH_PATTERNS.some(re => re.test(normalized))
}

export function chooseTargetMode(opts: {
  isFork: boolean
  forceNewPr: boolean
  headRef: string
  baseRef: string
}): {targetMode: TargetMode; targetBranch: string} {
  if (!opts.isFork && !opts.forceNewPr) {
    return {targetMode: 'head_branch', targetBranch: opts.headRef}
  }
  return {targetMode: 'new_base_pr', targetBranch: opts.baseRef}
}

export function detectEol(content: string): '\r\n' | '\n' {
  const crlfCount = (content.match(/\r\n/g) || []).length
  const lfCount = (content.replace(/\r\n/g, '').match(/\n/g) || []).length
  return crlfCount > lfCount ? '\r\n' : '\n'
}

export function lowestConfidenceOf(list: ResolutionConfidence[]): ResolutionConfidence {
  if (list.includes('low')) return 'low'
  if (list.includes('medium')) return 'medium'
  return 'high'
}

/**
 * Parses standard 2-way and diff3 git conflict hunks from file content.
 * Throws if markers are malformed or nested so we never corrupt a file.
 */
export function parseConflictHunks(content: string): {hunks: ConflictHunk[]; eol: '\r\n' | '\n'} {
  const eol = detectEol(content)
  const rawLines = content.split(/\r?\n/)
  const hunks: ConflictHunk[] = []

  let i = 0
  while (i < rawLines.length) {
    const line = rawLines[i]
    if (/^<{7}(?: |$)/.test(line)) {
      const startLine = i
      const oursLabel = line.slice(7).trim()
      const oursLines: string[] = []
      const ancestorLines: string[] = []
      const theirsLines: string[] = []
      let hasAncestor = false
      let section: 'ours' | 'ancestor' | 'theirs' = 'ours'
      let theirsLabel = ''
      let foundEnd = false

      i++
      while (i < rawLines.length) {
        const cur = rawLines[i]
        if (/^<{7}(?: |$)/.test(cur)) {
          throw new Error(`Nested conflict marker at line ${i + 1}`)
        }
        if (/^\|{7}(?: |$)/.test(cur) && section === 'ours') {
          hasAncestor = true
          section = 'ancestor'
          i++
          continue
        }
        if (cur === '=======' && (section === 'ours' || section === 'ancestor')) {
          section = 'theirs'
          i++
          continue
        }
        if (/^>{7}(?: |$)/.test(cur) && section === 'theirs') {
          theirsLabel = cur.slice(7).trim()
          foundEnd = true
          i++
          break
        }
        if (section === 'ours') oursLines.push(cur)
        else if (section === 'ancestor') ancestorLines.push(cur)
        else theirsLines.push(cur)
        i++
      }

      if (!foundEnd) {
        throw new Error(`Unterminated conflict marker starting at line ${startLine + 1}`)
      }

      const endLine = i
      const ctxStart = Math.max(0, startLine - CONTEXT_LINES)
      const ctxEnd = Math.min(rawLines.length, endLine + CONTEXT_LINES)

      hunks.push({
        index: hunks.length,
        startLine,
        endLine,
        ours: oursLines.join(eol),
        ancestor: hasAncestor ? ancestorLines.join(eol) : null,
        theirs: theirsLines.join(eol),
        oursLabel,
        theirsLabel,
        contextBefore: rawLines.slice(ctxStart, startLine).join(eol),
        contextAfter: rawLines.slice(endLine, ctxEnd).join(eol)
      })
      continue
    }
    i++
  }

  return {hunks, eol}
}

/**
 * Replaces conflict hunks in reverse order so earlier line indices stay valid.
 * Preserves all non-conflicted code and original line endings.
 */
export function applyHunkResolutions(
  content: string,
  hunks: ConflictHunk[],
  resolutions: HunkResolution[],
  eol: '\r\n' | '\n'
): string {
  if (hunks.length !== resolutions.length) {
    throw new Error('Resolution count does not match conflict hunk count')
  }
  const lines = content.split(/\r?\n/)
  for (let idx = hunks.length - 1; idx >= 0; idx--) {
    const hunk = hunks[idx]
    const resolved = resolutions[idx].resolvedContent.replace(/\r?\n/g, eol)
    const replacementLines = resolved.length === 0 ? [] : resolved.split(eol)
    lines.splice(hunk.startLine, hunk.endLine - hunk.startLine, ...replacementLines)
  }
  const output = lines.join(eol)
  if (hasConflictMarkers(output)) {
    throw new Error('Resolved output still contains conflict markers')
  }
  return output
}
