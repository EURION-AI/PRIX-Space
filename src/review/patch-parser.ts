import {normalizeNewlines} from '../boundary-utils'

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm

/**
 * Strip JS/C-style line (`//`) and block (`/* ... *\/`) comments while respecting
 * quoted strings, template literals, and URL schemes (http://, https://, file://, etc.).
 */
function stripCommentsSafely(
  line: string,
  state: {inMultiLineComment: boolean}
): string {
  let out = ''
  let inSingle = false
  let inDouble = false
  let inTemplate = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    const next = line[i + 1]

    if (state.inMultiLineComment) {
      if (ch === '*' && next === '/') {
        state.inMultiLineComment = false
        i++
      }
      continue
    }

    if (inSingle) {
      out += ch
      if (ch === '\\' && i + 1 < line.length) {
        out += line[++i]
      } else if (ch === "'") {
        inSingle = false
      }
      continue
    }

    if (inDouble) {
      out += ch
      if (ch === '\\' && i + 1 < line.length) {
        out += line[++i]
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }

    if (inTemplate) {
      out += ch
      if (ch === '\\' && i + 1 < line.length) {
        out += line[++i]
      } else if (ch === '`') {
        inTemplate = false
      }
      continue
    }

    if (ch === '/' && next === '*') {
      state.inMultiLineComment = true
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      // Preserve URL schemes like http://, https://, file://, postgres://, ws://
      if (i > 0 && line[i - 1] === ':') {
        out += '//'
        i++
        continue
      }
      break
    }

    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '`') {
      inTemplate = true
    }

    out += ch
  }

  return out
}

export const splitPatch = (patch: string | null | undefined): string[] => {
  if (patch == null) return []
  const normalized = normalizeNewlines(patch)
  const pattern = /(^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@).*$/gm
  const result: string[] = []
  let last = -1
  let match: RegExpExecArray | null
  while ((match = pattern.exec(normalized)) !== null) {
    if (last === -1) {
      last = match.index
    } else {
      result.push(normalized.substring(last, match.index))
      last = match.index
    }
  }
  if (last !== -1) result.push(normalized.substring(last))
  return result
}

export const patchStartEndLine = (
  patch: string
): {
  oldHunk: {startLine: number; endLine: number}
  newHunk: {startLine: number; endLine: number}
} | null => {
  const normalized = normalizeNewlines(patch)
  const pattern = new RegExp(HUNK_HEADER_RE.source, 'gm')
  const match = pattern.exec(normalized)
  if (match == null) return null
  const oldBegin = parseInt(match[1], 10)
  const oldDiff = match[2] !== undefined ? parseInt(match[2], 10) : 1
  const newBegin = parseInt(match[3], 10)
  const newDiff = match[4] !== undefined ? parseInt(match[4], 10) : 1
  return {
    oldHunk: {startLine: oldBegin, endLine: oldBegin + oldDiff - 1},
    newHunk: {startLine: newBegin, endLine: newBegin + newDiff - 1}
  }
}

type MultiLineImportKind = 'none' | 'brace' | 'paren' | 'backslash'

const NON_IMPORT_DECL_RE =
  /^\s*(?:(?:export\s+(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum)\b)|(?:async\s+)?function\b|class\b|interface\b|struct\b|trait\b|impl\b|enum\b|package\b|module\b|(?:async\s+)?def\b|func\b|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|mod|const|static|type)\b|fn\b|const\b|let\b|var\b|if\s+__name__|@[A-Za-z_][\w.]*\.(?:get|post|put|patch|delete|route)|(?:router|app)\.(?:get|post|put|patch|delete|use)\b|module\.exports\b)/i

const IMPORT_START_RE =
  /^\s*(?:import(?:\s+type)?\s+(?!\s*\()|import\s*\(\s*$|from\s+[A-Za-z0-9_.]+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s+(?:crate|self|super|std|[a-z_]\w*)::|using\s+(?:static\s+)?[A-Za-z_][\w.]*\s*;|#include\s*[<"][^>"]+[>"])/

function countUnquotedDelims(line: string, open: string, close: string): number {
  let delta = 0
  let inSingle = false
  let inDouble = false
  let inTick = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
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
    if (inTick) {
      if (ch === '\\') i++
      else if (ch === '`') inTick = false
      continue
    }
    if (ch === '/' && line[i + 1] === '/') break
    if (ch === "'") { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inTick = true; continue }
    if (ch === open) delta++
    else if (ch === close) delta--
  }
  return delta
}

function detectImportOpenKind(cleanLine: string): MultiLineImportKind {
  const trimmed = cleanLine.trimEnd()
  // Dynamic import() call expression is code, not a static import header
  if (/^\s*(?:const|let|var|return|await)\b/.test(cleanLine)) return 'none'
  if (trimmed.endsWith('\\')) return 'backslash'
  if (countUnquotedDelims(cleanLine, '{', '}') > 0) return 'brace'
  if (countUnquotedDelims(cleanLine, '(', ')') > 0) return 'paren'
  return 'none'
}

export const cleanAndCondenseHunk = (patch: string): string | null => {
  const normalized = normalizeNewlines(patch)
  const hunkInfo = patchStartEndLine(normalized)
  if (hunkInfo == null) return null

  const lines = normalized.split('\n').slice(1)
  if (lines[lines.length - 1] === '') lines.pop()

  let newLine = hunkInfo.newHunk.startLine
  const unifiedLines: string[] = []
  let importLines: string[] = []
  const commentState = {inMultiLineComment: false}
  let multiLineImportKind: MultiLineImportKind = 'none'
  let delimDepth = 0

  const flushImports = () => {
    if (importLines.length > 0) {
      if (importLines.length > 5) {
        unifiedLines.push(
          `  // [... ${importLines.length} lines of standard imports collapsed for review ...]`
        )
      } else {
        unifiedLines.push(...importLines)
      }
      importLines = []
    }
  }

  for (const line of lines) {
    if (line === '') continue
    const prefix = line.charAt(0)
    const contentLine = line.substring(1)

    if (prefix === '+' || prefix === ' ') {
      const cleanContent = stripCommentsSafely(contentLine, commentState)

      // Hard safety guard: never swallow unmistakable declarations inside an unclosed import
      if (
        multiLineImportKind !== 'none' &&
        NON_IMPORT_DECL_RE.test(cleanContent) &&
        !IMPORT_START_RE.test(cleanContent)
      ) {
        multiLineImportKind = 'none'
        delimDepth = 0
        flushImports()
      }

      if (multiLineImportKind !== 'none') {
        importLines.push(
          prefix === '+'
            ? `+ ${newLine}: ${contentLine}`
            : `  ${newLine}: ${contentLine}`
        )
        if (multiLineImportKind === 'brace') {
          delimDepth += countUnquotedDelims(cleanContent, '{', '}')
          if (delimDepth <= 0) {
            multiLineImportKind = 'none'
            delimDepth = 0
          }
        } else if (multiLineImportKind === 'paren') {
          delimDepth += countUnquotedDelims(cleanContent, '(', ')')
          if (delimDepth <= 0) {
            multiLineImportKind = 'none'
            delimDepth = 0
          }
        } else if (multiLineImportKind === 'backslash') {
          if (!cleanContent.trimEnd().endsWith('\\')) {
            multiLineImportKind = 'none'
          }
        }
        newLine++
        continue
      }

      const startsImport =
        IMPORT_START_RE.test(cleanContent) ||
        (/^\s*import\s+['"][^'"]+['"]/.test(cleanContent) &&
          !cleanContent.includes('{'))

      if (startsImport) {
        const openKind = detectImportOpenKind(cleanContent)
        if (openKind === 'brace') {
          multiLineImportKind = 'brace'
          delimDepth = countUnquotedDelims(cleanContent, '{', '}')
        } else if (openKind === 'paren') {
          multiLineImportKind = 'paren'
          delimDepth = countUnquotedDelims(cleanContent, '(', ')')
        } else if (openKind === 'backslash') {
          multiLineImportKind = 'backslash'
        }
        importLines.push(
          prefix === '+'
            ? `+ ${newLine}: ${contentLine}`
            : `  ${newLine}: ${contentLine}`
        )
        newLine++
        continue
      }
      flushImports()

      if (cleanContent.trim().length === 0) {
        newLine++
        continue
      }
      unifiedLines.push(
        prefix === '+'
          ? `+ ${newLine}: ${cleanContent}`
          : `  ${newLine}: ${cleanContent}`
      )
      newLine++
    } else if (prefix === '-') {
      flushImports()
      multiLineImportKind = 'none'
      delimDepth = 0
      const cleanContent = stripCommentsSafely(contentLine, commentState)
      if (cleanContent.trim().length > 0) {
        unifiedLines.push(`- ${cleanContent}`)
      }
    } else {
      flushImports()
      multiLineImportKind = 'none'
      delimDepth = 0
      unifiedLines.push(line)
    }
  }

  flushImports()
  return unifiedLines.join('\n')
}

export const parsePatch = (
  patch: string
): {oldHunk: string; newHunk: string} | null => {
  const normalized = normalizeNewlines(patch)
  const hunkInfo = patchStartEndLine(normalized)
  if (hunkInfo == null) return null

  const oldHunkLines: string[] = []
  const newHunkLines: string[] = []
  let newLine = hunkInfo.newHunk.startLine
  const lines = normalized.split('\n').slice(1)
  if (lines[lines.length - 1] === '') lines.pop()

  const skipStart = 3
  const skipEnd = 3
  let currentLine = 0
  const removalOnly = !lines.some(line => line.startsWith('+'))

  for (const line of lines) {
    currentLine++
    if (line.startsWith('-')) {
      oldHunkLines.push(line.substring(1))
    } else if (line.startsWith('+')) {
      newHunkLines.push(`${newLine}: ${line.substring(1)}`)
      newLine++
    } else {
      oldHunkLines.push(line)
      if (
        removalOnly ||
        (currentLine > skipStart && currentLine <= lines.length - skipEnd)
      ) {
        newHunkLines.push(`${newLine}: ${line}`)
      } else {
        newHunkLines.push(line)
      }
      newLine++
    }
  }

  return {oldHunk: oldHunkLines.join('\n'), newHunk: newHunkLines.join('\n')}
}

export const isSmallNonLogicHunk = (hunk: string): boolean => {
  const lines = normalizeNewlines(hunk)
    .split('\n')
    .filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---')))
  if (lines.length > 5) return false
  const logicPatterns = [
    /\b(if|else|for|while|switch|case|break|return|throw|try|catch|finally|async|await|function|class|const|let|var)\b/,
    /[\+\-\*\/\=\!\&\|\>\<]=?/,
    /\b(true|false|null|undefined)\b/
  ]
  return !lines.some(l => logicPatterns.some(p => p.test(l.slice(1))))
}

export const validateLineRange = (
  startLine: number,
  endLine: number,
  patches: Array<[number, number, string]>
): boolean => {
  for (const [patchStart, patchEnd] of patches) {
    if (startLine >= patchStart && endLine <= patchEnd) {
      return true
    }
  }
  return false
}
