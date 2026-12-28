import * as crypto from 'crypto'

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
  /^(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum)\b|(?:async\s+)?function\b|class\b|interface\b|type\s+\w+\s*=|const\s+\w+\s*=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>|(?:async\s+)?def\s+\w+\s*\(|func\s+(?:\([^)]*\)\s*)?\w+\s*\(|pub\s+(?:async\s+)?fn\s+\w+|fn\s+\w+|impl\b|describe\s*\(|it\s*\(|test\s*\()/

/**
 * Strip a leading unified-diff prefix ('+', '-', or ' ') without altering content.
 */
function stripDiffLinePrefix(line: string): string {
  return line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')
    ? line.slice(1)
    : line
}

/**
 * True when a line is a standalone comment, JSDoc line, Python comment (not shebang),
 * or decorator attached immediately above a top-level declaration.
 */
function isStandaloneCommentOrDecorator(raw: string): boolean {
  const t = raw.trim()
  if (!t) return false
  if (t.startsWith('//')) return true
  if (t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/')) return true
  if (t.startsWith('#') && !t.startsWith('#!')) return true
  if (/^@[A-Za-z_][\w.]*(?:\([^)]*\))?$/.test(t)) return true
  return false
}

/**
 * Walk backward from a declaration line index to include contiguous leading
 * comments/JSDoc/decorators so they stay attached to their declaration.
 */
function backtrackLeadingComments(
  lines: string[],
  declIdx: number,
  minIdx: number,
  isDiff: boolean
): number {
  let idx = declIdx
  let inBlock = false
  let blockScanned = 0

  while (idx > minIdx) {
    const prevRaw = isDiff
      ? stripDiffLinePrefix(lines[idx - 1])
      : lines[idx - 1]
    const prevTrim = prevRaw.trim()

    if (!prevTrim) break

    if (inBlock) {
      idx--
      blockScanned++
      if (prevTrim.includes('/*')) {
        inBlock = false
        blockScanned = 0
      } else if (blockScanned > 20) {
        // Avoid walking blindly past an unmatched closing marker
        return declIdx
      }
      continue
    }

    if (prevTrim.endsWith('*/') && !prevTrim.startsWith('/*')) {
      inBlock = true
      blockScanned = 1
      idx--
      continue
    }

    if (isStandaloneCommentOrDecorator(prevRaw)) {
      idx--
      continue
    }

    break
  }

  // If we hit minIdx while still inside an unclosed block comment, don't split inside it
  return inBlock ? declIdx : idx
}

/**
 * Update a lightweight brace-depth counter for a single line, ignoring braces
 * inside quotes and simple comments.
 */
function scanBraceDepth(
  line: string,
  state: {depth: number; inBlockComment: boolean; inTemplate: boolean}
): void {
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    const next = line[i + 1]

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false
        i++
      }
      continue
    }

    if (inSingle) {
      if (ch === '\\') i++
      else if (ch === "'") inSingle = false
      continue
    }

    if (inDouble) {
      if (ch === '\\') i++
      else if (ch === '"') inDouble = false
      continue
    }

    if (state.inTemplate) {
      if (ch === '\\') i++
      else if (ch === '`') state.inTemplate = false
      continue
    }

    if (ch === '/' && next === '*') {
      state.inBlockComment = true
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      break
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '`') {
      state.inTemplate = true
      continue
    }

    if (ch === '{') state.depth++
    else if (ch === '}' && state.depth > 0) state.depth--
  }
}

/**
 * Truncate source code at the cleanest structural boundary (top-level declaration,
 * closing brace returning to depth 0, blank line between blocks, or newline)
 * instead of slicing mid-function or mid-line.
 */
export function smartTruncateCode(
  content: string,
  maxLength: number,
  marker = '\n... [truncated at boundary]'
): string {
  const normalized = normalizeNewlines(content)
  if (normalized.length <= maxLength) return normalized
  if (maxLength <= 0) return ''

  const budget =
    maxLength > marker.length + 20 ? maxLength - marker.length : maxLength
  const lines = normalized.split('\n')

  let offset = 0
  const braceState = {depth: 0, inBlockComment: false, inTemplate: false}

  let bestTopDecl = -1
  let bestCloseBrace = -1
  let bestTopBlank = -1
  let bestAnyBlank = -1
  let bestNewline = -1
  const minAccept = Math.floor(budget * 0.25)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    const lineEnd = offset + line.length

    if (offset > budget) break

    const depthBefore = braceState.depth
    if (i > 0 && offset >= minAccept) {
      if (depthBefore === 0 && TOP_LEVEL_DECL_RE.test(trimmed)) {
        const backIdx = backtrackLeadingComments(lines, i, 1, false)
        let declOffset = offset
        for (let j = i - 1; j >= backIdx; j--) {
          declOffset -= lines[j].length + 1
        }
        if (declOffset > 0 && declOffset >= Math.floor(minAccept * 0.5)) {
          bestTopDecl = declOffset
        } else {
          bestTopDecl = offset
        }
      } else if (depthBefore === 0 && trimmed === '') {
        bestTopBlank = offset
      } else if (trimmed === '') {
        bestAnyBlank = offset
      }
    }

    scanBraceDepth(line, braceState)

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
export function splitOversizedHunk(hunk: string, maxChars: number): string[] {
  const normalized = normalizeNewlines(hunk)
  if (normalized.length <= maxChars || maxChars <= 200) {
    return [normalized]
  }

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

    while (idx < bodyLines.length) {
      const line = bodyLines[idx]
      const addLen = line.length + 1
      if (idx > startIdx && chunkLen + addLen > bodyBudget) {
        break
      }

      const relOffset = chunkLen
      if (idx > startIdx && relOffset >= Math.floor(bodyBudget * 0.45)) {
        const content =
          line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')
            ? line.slice(1)
            : line
        const trimmed = content.trim()
        if (TOP_LEVEL_DECL_RE.test(trimmed)) {
          bestDecl = idx
        } else if (trimmed === '' && !line.startsWith('\\')) {
          bestBlank = idx
        } else if (trimmed === '}' || trimmed === '};' || trimmed === '})') {
          bestClose = idx + 1 // include closing brace in current chunk
        }
      }

      chunkLen += addLen
      idx++
    }

    let splitEnd = idx
    if (idx < bodyLines.length) {
      if (bestDecl > startIdx) {
        splitEnd = backtrackLeadingComments(bodyLines, bestDecl, startIdx + 1, true)
      } else if (bestClose > startIdx && bestClose <= idx) splitEnd = bestClose
      else if (bestBlank > startIdx) splitEnd = bestBlank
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
