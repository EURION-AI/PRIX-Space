import * as crypto from 'crypto'
import {
  getLanguageProfile,
  isLikelyRegexStart,
  isRustLifetimeAt,
  type LanguageProfile
} from './language-profiles'

/**
 * Shared boundary-aware splitting, truncation, hashing, and GitHub safety helpers.
 * Avoids cutting mid-function, mid-block, mid-line, mid-sentence, or mid-fence.
 */

export const GITHUB_MAX_COMMENT_CHARS = 65536
export const GITHUB_SAFE_COMMENT_CHARS = 60000

/**
 * Normalize CRLF (\r\n) and standalone CR (\r) line endings to LF (\n).
 */
export function normalizeNewlines(text: string): string {
  if (!text) return ''
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/**
 * Collision-resistant short SHA-256 hex digest for cache/dedup keys.
 */
export function safeSha256Short(text: string, length = 16): string {
  return crypto
    .createHash('sha256')
    .update(text)
    .digest('hex')
    .slice(0, Math.max(8, length))
}

/**
 * Clamp a 1-based line number safely into [1, max(1, totalLines)].
 */
export function clampLine(line: number, totalLines: number): number {
  const max = Math.max(1, totalLines)
  if (!Number.isFinite(line)) return 1
  return Math.min(max, Math.max(1, Math.trunc(line)))
}

const TOP_LEVEL_DECL_RE =
  /^(?:export\s+(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum)\b|(?:module\.)?exports\.\w+\s*=|(?:async\s+)?function\b|class\b|interface\b|type\s+\w+\s*=|const\s+\w+\s*=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>|(?:async\s+)?def\s+\w+\s*\(|defmodule\s+[\w.]+|def\s+\w+|func\s+(?:\([^)]*\)\s*)?\w+\s*\(|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|mod)\s+\w+|fn\s+\w+|impl\b|(?:public|private|protected|internal)\s+(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:async\s+)?(?:synchronized\s+)?(?:class|interface|enum|record|[\w<>\[\]]+\s+\w+\s*\()|local\s+function\s+\w+|CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|TABLE|TRIGGER|VIEW|INDEX)\b|describe\s*\(|it\s*\(|test\s*\(|resource\s+"|module\s+"|variable\s+")/i

/**
 * Strip a leading unified-diff prefix ('+', '-', or ' ') without altering content.
 */
function stripDiffLinePrefix(line: string): string {
  return line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')
    ? line.slice(1)
    : line
}

function getIndentWidth(raw: string): number {
  let width = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 4
    else break
  }
  return width
}

/**
 * True when a line is a standalone comment, docstring line, Python comment (not shebang),
 * or decorator/attribute attached immediately above a declaration.
 */
function isStandaloneCommentOrDecorator(
  raw: string,
  profile: LanguageProfile
): boolean {
  const t = raw.trim()
  if (!t) return false
  if (t.startsWith('#!')) return false
  for (const prefix of profile.commentPrefixes) {
    if (t.startsWith(prefix)) return true
  }
  if (/^@[A-Za-z_][\w.]*(?:\(.*\))?$/.test(t)) return true
  if (/^#\[[^\]]*\]$/.test(t)) return true
  return false
}

/**
 * Walk backward from a declaration line index to include contiguous leading
 * comments/JSDoc/decorators/attributes so they stay attached to their declaration.
 */
function backtrackLeadingComments(
  lines: string[],
  declIdx: number,
  minIdx: number,
  isDiff: boolean,
  profile: LanguageProfile
): number {
  let idx = declIdx
  let inBlock = false
  let blockScanned = 0
  const maxBlockScan = 80

  while (idx > minIdx) {
    const prevRaw = isDiff
      ? stripDiffLinePrefix(lines[idx - 1])
      : lines[idx - 1]
    const prevTrim = prevRaw.trim()

    if (!prevTrim) break

    if (inBlock) {
      idx--
      blockScanned++
      if (prevTrim.includes('/*') || prevTrim.includes('<!--')) {
        inBlock = false
        blockScanned = 0
      } else if (blockScanned > maxBlockScan) {
        // Avoid walking blindly past an unmatched closing marker
        return declIdx
      }
      continue
    }

    if (
      (prevTrim.endsWith('*/') && !prevTrim.startsWith('/*')) ||
      (prevTrim.endsWith('-->') && !prevTrim.startsWith('<!--'))
    ) {
      inBlock = true
      blockScanned = 1
      idx--
      continue
    }

    if (isStandaloneCommentOrDecorator(prevRaw, profile)) {
      idx--
      continue
    }

    break
  }

  // If we hit minIdx while still inside an unclosed block comment, don't split inside it
  return inBlock ? declIdx : idx
}

/**
 * Update a profile-aware brace-depth counter for a single line, ignoring braces
 * inside quotes, template literals, raw strings, regex literals, lifetimes, and comments.
 */
function scanBraceDepth(
  line: string,
  state: {
    depth: number
    blockDepth: number
    inTemplate: boolean
    inTripleQuote: '"""' | "'''" | null
    inDollarQuote: string | null
  },
  profile: LanguageProfile
): void {
  const bc = profile.blockComment
  let inSingle = false
  let inDouble = false
  let inRegex = false
  let inRegexClass = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    const next = line[i + 1]

    if (state.blockDepth > 0 && bc) {
      if (bc.nested && line.startsWith(bc.open, i)) {
        state.blockDepth++
        i += bc.open.length - 1
      } else if (line.startsWith(bc.close, i)) {
        state.blockDepth--
        i += bc.close.length - 1
      }
      continue
    }

    if (state.inDollarQuote !== null) {
      if (line.startsWith(state.inDollarQuote, i)) {
        i += state.inDollarQuote.length - 1
        state.inDollarQuote = null
      }
      continue
    }

    if (state.inTripleQuote !== null) {
      if (ch === '\\') i++
      else if (line.startsWith(state.inTripleQuote, i)) {
        i += 2
        state.inTripleQuote = null
      }
      continue
    }

    if (state.inTemplate) {
      if (profile.id === 'js_ts' && ch === '\\') i++
      else if (ch === '`') state.inTemplate = false
      continue
    }

    if (inRegex) {
      if (ch === '\\') i++
      else if (ch === '[') inRegexClass = true
      else if (ch === ']') inRegexClass = false
      else if (ch === '/' && !inRegexClass) inRegex = false
      continue
    }

    if (inSingle) {
      if (profile.doubledSingleQuoteEscape && ch === "'" && next === "'") i++
      else if (!profile.doubledSingleQuoteEscape && ch === '\\') i++
      else if (ch === "'") inSingle = false
      continue
    }

    if (inDouble) {
      if (ch === '\\') i++
      else if (ch === '"') inDouble = false
      continue
    }

    if (bc && line.startsWith(bc.open, i)) {
      state.blockDepth = 1
      i += bc.open.length - 1
      continue
    }

    let hitLineComment = false
    for (const lc of profile.lineComments) {
      if (line.startsWith(lc, i)) {
        if (lc === '//' && i > 0 && line[i - 1] === ':') break
        hitLineComment = true
        break
      }
    }
    if (hitLineComment) break

    if (profile.supportsDollarQuote && ch === '$') {
      const dm = line.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/)
      if (dm) {
        state.inDollarQuote = dm[0]
        i += dm[0].length - 1
        continue
      }
    }

    if (profile.supportsTripleQuotes && (ch === '"' || ch === "'")) {
      const triple = ch === '"' ? '"""' : "'''"
      if (line.startsWith(triple, i)) {
        state.inTripleQuote = triple
        i += 2
        continue
      }
    }

    if (profile.supportsRegexLiterals && ch === '/' && isLikelyRegexStart(line, i)) {
      inRegex = true
      inRegexClass = false
      continue
    }

    if (ch === "'") {
      if (profile.supportsLifetimes && isRustLifetimeAt(line, i)) continue
      if (profile.supportsSingleQuoteStrings) inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '`' && profile.supportsBacktick) {
      state.inTemplate = true
      continue
    }

    if (ch === '{') state.depth++
    else if (ch === '}' && state.depth > 0) state.depth--
  }
}

/**
 * Truncate source code at the cleanest structural boundary (top-level declaration,
 * closing brace returning to depth 0, minimum-indent drop for brace-less / unknown
 * languages, blank line, or newline) instead of slicing mid-function or mid-line.
 * Strictly guarantees output length <= maxLength when maxLength >= 0.
 */
export function smartTruncateCode(
  content: string,
  maxLength: number,
  marker = '\n... [truncated at boundary]',
  filename?: string
): string {
  const normalized = normalizeNewlines(content)
  if (normalized.length <= maxLength) return normalized
  if (maxLength <= 0) return ''
  if (maxLength <= marker.length + 20) {
    return normalized.slice(0, maxLength)
  }

  const profile = getLanguageProfile(filename)
  const budget = maxLength - marker.length
  const lines = normalized.split('\n')

  let offset = 0
  const braceState = {
    depth: 0,
    blockDepth: 0,
    inTemplate: false,
    inTripleQuote: null as '"""' | "'''" | null,
    inDollarQuote: null as string | null
  }

  let bestTopDecl = -1
  let bestCloseBrace = -1
  let bestIndentDrop = -1
  let bestTopBlank = -1
  let bestAnyBlank = -1
  let bestNewline = -1
  let minSeenIndent = Infinity
  const minAccept = Math.floor(budget * 0.25)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    const lineEnd = offset + line.length

    if (offset > budget) break

    const depthBefore = braceState.depth
    const indent = trimmed ? getIndentWidth(line) : Infinity
    if (trimmed && indent < minSeenIndent) minSeenIndent = indent

    if (i > 0 && offset >= minAccept) {
      if (depthBefore === 0 && TOP_LEVEL_DECL_RE.test(trimmed)) {
        const backIdx = backtrackLeadingComments(lines, i, 1, false, profile)
        let declOffset = offset
        for (let j = i - 1; j >= backIdx; j--) {
          declOffset -= lines[j].length + 1
        }
        bestTopDecl =
          declOffset > 0 && declOffset >= Math.floor(minAccept * 0.5)
            ? declOffset
            : offset
      } else if (
        trimmed &&
        !profile.braceScoped &&
        indent <= minSeenIndent &&
        i > 0 &&
        lines[i - 1].trim() === ''
      ) {
        const backIdx = backtrackLeadingComments(lines, i, 1, false, profile)
        let dropOffset = offset
        for (let j = i - 1; j >= backIdx; j--) {
          dropOffset -= lines[j].length + 1
        }
        bestIndentDrop =
          dropOffset > 0 && dropOffset >= Math.floor(minAccept * 0.5)
            ? dropOffset
            : offset
      } else if (depthBefore === 0 && trimmed === '') {
        bestTopBlank = offset
      } else if (trimmed === '') {
        bestAnyBlank = offset
      }
    }

    scanBraceDepth(line, braceState, profile)

    if (lineEnd <= budget) {
      bestNewline = lineEnd
      if (
        depthBefore > 0 &&
        braceState.depth === 0 &&
        trimmed.startsWith('}') &&
        lineEnd >= minAccept
      ) {
        bestCloseBrace = lineEnd
      }
    }

    offset = lineEnd + 1
  }

  let cut = -1
  if (bestTopDecl > 0) cut = bestTopDecl
  else if (bestCloseBrace > 0) cut = bestCloseBrace
  else if (bestIndentDrop > 0) cut = bestIndentDrop
  else if (bestTopBlank > 0) cut = bestTopBlank
  else if (bestAnyBlank > 0) cut = bestAnyBlank
  else if (bestNewline > 0) cut = bestNewline

  if (cut > 0) {
    return normalized.slice(0, cut).trimEnd() + marker
  }

  // Single very long line: cut at last whitespace before hard char slice
  const slice = normalized.slice(0, budget)
  const lastSpace = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('\t'))
  if (lastSpace > Math.floor(budget * 0.5)) {
    return slice.slice(0, lastSpace).trimEnd() + marker
  }

  return slice + marker
}

/**
 * Cap individual extremely long lines (e.g. minified bundles/data blobs) at prompt
 * build time without altering unified-diff `@@` line counts.
 */
export function truncateOversizedLines(
  text: string,
  maxLineChars = 4000,
  marker = ' ... [line truncated]'
): string {
  if (!text || maxLineChars <= marker.length + 16) return text
  const lines = normalizeNewlines(text).split('\n')
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > maxLineChars) {
      lines[i] = lines[i].slice(0, maxLineChars - marker.length) + marker
      changed = true
    }
  }
  return changed ? lines.join('\n') : text
}

/**
 * Truncate prose, findings, or logs at paragraph, line, sentence, or word
 * boundaries instead of cutting mid-sentence or mid-word.
 */
export function smartTruncateText(
  text: string,
  maxLength: number,
  marker = '\n... [truncated]'
): string {
  const normalized = normalizeNewlines(text)
  if (normalized.length <= maxLength) return normalized
  if (maxLength <= 0) return ''

  const budget =
    maxLength > marker.length + 10 ? maxLength - marker.length : maxLength
  const window = normalized.slice(0, budget)
  const minAccept = Math.floor(budget * 0.35)

  // 1. Paragraph break
  const paraIdx = window.lastIndexOf('\n\n')
  if (paraIdx >= minAccept) {
    return window.slice(0, paraIdx).trimEnd() + marker
  }

  // 2. Line break
  const lineIdx = window.lastIndexOf('\n')
  if (lineIdx >= minAccept) {
    return window.slice(0, lineIdx).trimEnd() + marker
  }

  // 3. Sentence ending (. ! ? followed by space or end)
  const sentenceMatches = [...window.matchAll(/[.!?](?=\s|$)/g)]
  for (let i = sentenceMatches.length - 1; i >= 0; i--) {
    const end = (sentenceMatches[i].index ?? 0) + 1
    if (end >= minAccept) {
      return window.slice(0, end).trimEnd() + marker
    }
  }

  // 4. Any newline even if earlier
  if (lineIdx > 0) {
    return window.slice(0, lineIdx).trimEnd() + marker
  }

  // 5. Word boundary
  const spaceIdx = window.lastIndexOf(' ')
  if (spaceIdx > Math.floor(budget * 0.4)) {
    return window.slice(0, spaceIdx).trimEnd() + marker
  }

  return window + marker
}

/**
 * Split an oversized unified diff hunk into smaller valid hunks with accurate
 * @@ headers, cutting at function/block/blank-line boundaries instead of mid-line.
 */
export function splitOversizedHunk(
  hunk: string,
  maxChars: number,
  filename?: string
): string[] {
  const normalized = normalizeNewlines(hunk)
  if (normalized.length <= maxChars || maxChars <= 200) {
    return [normalized]
  }

  const profile = getLanguageProfile(filename)
  const lines = normalized.split('\n')
  const headerMatch = lines[0]?.match(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/
  )

  if (!headerMatch) {
    // Fallback for non-@@ formatted hunk text: split strictly on line boundaries
    const chunks: string[] = []
    let current: string[] = []
    let currentLen = 0
    for (const line of lines) {
      const addLen = line.length + 1
      if (current.length > 0 && currentLen + addLen > maxChars) {
        chunks.push(current.join('\n'))
        current = []
        currentLen = 0
      }
      current.push(line)
      currentLen += addLen
    }
    if (current.length > 0) chunks.push(current.join('\n'))
    return chunks
  }

  let oldCursor = parseInt(headerMatch[1], 10)
  let newCursor = parseInt(headerMatch[3], 10)
  const suffix = headerMatch[5] || ''
  const bodyLines = lines.slice(1)

  const headerReserve = 64
  const bodyBudget = Math.max(200, maxChars - headerReserve)
  const chunks: string[] = []

  let idx = 0
  while (idx < bodyLines.length) {
    const startIdx = idx
    const chunkOldStart = oldCursor
    const chunkNewStart = newCursor
    let chunkLen = 0

    // Track best line-level split indices inside this chunk
    let bestDecl = -1
    let bestClose = -1
    let bestBlank = -1
    let bestLowIndent = -1
    let bestLowIndentVal = Infinity
    let bestCommentBreak = -1

    while (idx < bodyLines.length) {
      const line = bodyLines[idx]
      const addLen = line.length + 1
      if (idx > startIdx && chunkLen + addLen > bodyBudget) {
        break
      }

      const relOffset = chunkLen
      if (idx > startIdx && relOffset >= Math.floor(bodyBudget * 0.45)) {
        const content = stripDiffLinePrefix(line)
        const trimmed = content.trim()
        const indent = trimmed ? getIndentWidth(content) : Infinity
        if (TOP_LEVEL_DECL_RE.test(trimmed)) {
          bestDecl = idx
        } else if (trimmed === '' && !line.startsWith('\\')) {
          bestBlank = idx
        } else if (
          trimmed === '}' ||
          trimmed === '};' ||
          trimmed === '})' ||
          trimmed === 'end' ||
          /^<\/[A-Za-z][\w.-]*>\s*$/.test(trimmed)
        ) {
          bestClose = idx + 1 // include closing delimiter/tag in current chunk
        } else if (trimmed && indent <= bestLowIndentVal) {
          // Universal fallback for monolithic functions & unknown languages:
          // pick the LATEST line at the lowest local indentation so chunks fill
          // near 100% of budget instead of cutting early at 45%.
          if (indent < bestLowIndentVal) {
            bestLowIndentVal = indent
            bestCommentBreak = -1
          }
          bestLowIndent = idx
          if (isStandaloneCommentOrDecorator(content, profile)) {
            bestCommentBreak = idx
          }
        }
      }

      chunkLen += addLen
      idx++
    }

    let splitEnd = idx
    if (idx < bodyLines.length) {
      if (bestDecl > startIdx) {
        splitEnd = backtrackLeadingComments(bodyLines, bestDecl, startIdx + 1, true, profile)
      } else if (bestClose > startIdx && bestClose <= idx) {
        splitEnd = bestClose
      } else if (bestBlank > startIdx) {
        splitEnd = bestBlank
      } else if (bestCommentBreak > startIdx) {
        splitEnd = bestCommentBreak
      } else if (bestLowIndent > startIdx) {
        splitEnd = backtrackLeadingComments(bodyLines, bestLowIndent, startIdx + 1, true, profile)
      }
      // Never end a chunk on a dangling standalone comment or decorator/attribute
      let backGuard = 0
      while (splitEnd > startIdx + 1 && backGuard < 8) {
        const lastRaw = stripDiffLinePrefix(bodyLines[splitEnd - 1])
        if (!isStandaloneCommentOrDecorator(lastRaw, profile)) break
        splitEnd--
        backGuard++
      }
    }

    const slice = bodyLines.slice(startIdx, splitEnd)
    let oldCount = 0
    let newCount = 0
    for (const l of slice) {
      if (l.startsWith('+') && !l.startsWith('+++')) {
        newCount++
      } else if (l.startsWith('-') && !l.startsWith('---')) {
        oldCount++
      } else if (l.startsWith('\\')) {
        // "\ No newline at end of file" doesn't advance line counts
      } else {
        oldCount++
        newCount++
      }
    }

    const header = `@@ -${chunkOldStart},${oldCount} +${chunkNewStart},${newCount} @@${suffix}`
    chunks.push([header, ...slice].join('\n'))

    oldCursor = chunkOldStart + oldCount
    newCursor = chunkNewStart + newCount
    idx = splitEnd
  }

  return chunks
}

/**
 * Count unmatched triple-backtick code fences to keep split markdown valid.
 */
function findOpenFence(text: string): string | null {
  let openFence: string | null = null
  for (const line of text.split('\n')) {
    const match = line.match(/^(\s*`{3,})([^`]*)$/)
    if (!match) continue
    if (!openFence) {
      openFence = match[1].trim()
    } else if (match[1].trim().length >= openFence.length && !match[2].trim()) {
      openFence = null
    }
  }
  return openFence
}

/**
 * Split oversized Markdown into GitHub-safe parts (<= maxChars) without breaking
 * <details> sections or fenced code blocks.
 */
export function splitMarkdownForGithub(
  body: string,
  maxChars = GITHUB_SAFE_COMMENT_CHARS
): string[] {
  const normalized = normalizeNewlines(body)
  if (normalized.length <= maxChars) return [normalized]

  const parts: string[] = []
  let remaining = normalized
  const fenceReserve = 128
  const budget = Math.max(1000, maxChars - fenceReserve)

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, budget)
    const minAccept = Math.floor(budget * 0.3)

    let cut = -1
    const candidates = [
      {idx: window.lastIndexOf('\n</details>\n'), add: '\n</details>\n'.length},
      {idx: window.lastIndexOf('\n---\n'), add: '\n---\n'.length},
      {idx: window.lastIndexOf('\n### '), add: 1},
      {idx: window.lastIndexOf('\n## '), add: 1},
      {idx: window.lastIndexOf('\n\n'), add: 2},
      {idx: window.lastIndexOf('\n'), add: 1}
    ]

    for (const c of candidates) {
      if (c.idx >= minAccept) {
        cut = c.idx + c.add
        break
      }
    }

    if (cut <= 0) {
      const spaceIdx = window.lastIndexOf(' ')
      cut = spaceIdx >= minAccept ? spaceIdx + 1 : budget
    }

    let chunk = remaining.slice(0, cut).trimEnd()
    remaining = remaining.slice(cut).trimStart()

    const openFence = findOpenFence(chunk)
    if (openFence) {
      chunk += `\n${openFence}`
      remaining = `${openFence}\n${remaining}`
    }

    parts.push(chunk)
  }

  if (remaining.length > 0) {
    parts.push(remaining)
  }

  return parts
}

/**
 * Cap a single GitHub comment/review body cleanly below GitHub's 65,536-char limit,
 * closing any unclosed code fence or <details> tag so rendering never breaks.
 */
export function capGithubBody(
  body: string,
  maxChars = GITHUB_SAFE_COMMENT_CHARS
): string {
  const normalized = normalizeNewlines(body)
  if (normalized.length <= maxChars) return normalized

  const notice =
    '\n\n---\n\n> _Output truncated to fit GitHub comment size limits._'
  const budget = Math.max(500, maxChars - notice.length - 64)
  const window = normalized.slice(0, budget)
  const minAccept = Math.floor(budget * 0.35)

  let cut = -1
  const candidates = [
    {idx: window.lastIndexOf('\n</details>'), add: '\n</details>'.length},
    {idx: window.lastIndexOf('\n---\n'), add: 1},
    {idx: window.lastIndexOf('\n\n'), add: 0},
    {idx: window.lastIndexOf('\n'), add: 0}
  ]

  for (const c of candidates) {
    if (c.idx >= minAccept) {
      cut = c.idx + c.add
      break
    }
  }

  let out = (cut > 0 ? window.slice(0, cut) : window).trimEnd()
  const openFence = findOpenFence(out)
  if (openFence) {
    out += `\n${openFence}`
  }

  const openDetails = (out.match(/<details\b/gi) || []).length
  const closeDetails = (out.match(/<\/details>/gi) || []).length
  for (let i = 0; i < openDetails - closeDetails; i++) {
    out += '\n</details>'
  }

  return out + notice
}

/**
 * Extract the relevant window of an annotated diff around [startLine, endLine]
 * so Pass-2 verification sees issues past char 12,000 in large batches.
 */
export function extractRelevantHunkWindow(
  annotatedDiff: string,
  startLine: number,
  endLine: number,
  maxChars = 12000,
  padding = 25
): string {
  const normalized = normalizeNewlines(annotatedDiff)
  if (normalized.length <= maxChars) return normalized

  const lo = Math.max(1, Math.min(startLine, endLine) - padding)
  const hi = Math.max(startLine, endLine) + padding
  const lines = normalized.split('\n')

  let currentHeader = ''
  const selected: string[] = []
  let inWindow = false
  let lastAddedHeader = ''

  for (const line of lines) {
    if (line.startsWith('@@')) {
      currentHeader = line
      inWindow = false
      continue
    }

    const numMatch = line.match(/^[+-]?\s*(\d+):/)
    if (numMatch) {
      const n = parseInt(numMatch[1], 10)
      if (n >= lo && n <= hi) {
        if (currentHeader && currentHeader !== lastAddedHeader) {
          if (selected.length > 0) selected.push('...')
          selected.push(currentHeader)
          lastAddedHeader = currentHeader
        }
        selected.push(line)
        inWindow = true
      } else {
        inWindow = false
      }
    } else if (inWindow) {
      selected.push(line)
    }
  }

  if (selected.length === 0) {
    return smartTruncateCode(normalized, maxChars)
  }

  const joined = selected.join('\n')
  return joined.length <= maxChars
    ? joined
    : smartTruncateCode(joined, maxChars)
}

/**
 * Keep the most recent whole lines of accumulated text (e.g. previousFindings)
 * within a hard character cap so later batches never starve.
 */
export function capTailLines(text: string, maxChars: number): string {
  const normalized = normalizeNewlines(text)
  if (normalized.length <= maxChars) return normalized
  if (maxChars <= 0) return ''

  const lines = normalized.split('\n')
  const kept: string[] = []
  let used = 0
  const prefix = '... [earlier findings omitted]\n'
  const budget = Math.max(0, maxChars - prefix.length)

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    const cost = line.length + (kept.length > 0 ? 1 : 0)
    if (kept.length > 0 && used + cost > budget) break
    if (kept.length === 0 && cost > budget) {
      return prefix + smartTruncateText(line, budget, '...')
    }
    kept.unshift(line)
    used += cost
  }

  return prefix + kept.join('\n')
}
