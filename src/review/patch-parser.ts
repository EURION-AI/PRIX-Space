import {normalizeNewlines} from '../boundary-utils'
import {
  getLanguageProfile,
  isLikelyRegexStart,
  isRustLifetimeAt,
  refineLanguageProfile,
  type LanguageProfile
} from '../language-profiles'

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm

interface LexerState {
  blockDepth: number
  inTemplate: boolean
  inTripleQuote: '"""' | "'''" | null
  inDollarQuote: string | null
  inRawHashHashes: number | null
  inCppRawDelim: string | null
  inHeredocTag: string | null
  inVerbatimAt: boolean
}

function createLexerState(): LexerState {
  return {
    blockDepth: 0,
    inTemplate: false,
    inTripleQuote: null,
    inDollarQuote: null,
    inRawHashHashes: null,
    inCppRawDelim: null,
    inHeredocTag: null,
    inVerbatimAt: false
  }
}

function matchesAt(line: string, idx: number, token: string): boolean {
  if (idx + token.length > line.length) return false
  for (let k = 0; k < token.length; k++) {
    if (line[idx + k] !== token[k]) return false
  }
  return true
}

/**
 * Profile-aware comment stripper that safely preserves strings, multi-line
 * templates, Go raw backticks, SQL dollar/escaped quotes, Rust lifetimes &
 * nested block comments, Python triple quotes, and JS/TS regex literals.
 *
 * For `universal` (unknown) profiles, returns the line untouched so code can
 * never be silently swallowed.
 */
function stripCommentsSafely(
  line: string,
  state: LexerState,
  profile: LanguageProfile
): string {
  if (!profile.safeToStripComments) return line

  // PHP heredoc/nowdoc terminator line (supports PHP 7.3+ indented closers)
  if (state.inHeredocTag !== null) {
    const trimmed = line.trimStart()
    if (
      trimmed.startsWith(state.inHeredocTag) &&
      (trimmed.length === state.inHeredocTag.length ||
        /^[,;)\]\s]/.test(trimmed[state.inHeredocTag.length]))
    ) {
      state.inHeredocTag = null
    }
    return line
  }

  const bc = profile.blockComment
  let out = ''
  let inSingle = false
  let inDouble = false
  let inRegex = false
  let inRegexClass = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    const next = line[i + 1]

    // 1. Inside block comment (supports nesting when profile enables it)
    if (state.blockDepth > 0 && bc) {
      if (bc.nested && matchesAt(line, i, bc.open)) {
        state.blockDepth++
        i += bc.open.length - 1
        continue
      }
      if (matchesAt(line, i, bc.close)) {
        state.blockDepth--
        i += bc.close.length - 1
        continue
      }
      continue
    }

    // 1b. Inside C++ raw string literal: R"delim( ... )delim"
    if (state.inCppRawDelim !== null) {
      const close = `)${state.inCppRawDelim}"`
      if (matchesAt(line, i, close)) {
        out += close
        i += close.length - 1
        state.inCppRawDelim = null
      } else {
        out += ch
      }
      continue
    }

    // 1c. Inside C# verbatim string: @"..." (doubled "" escapes)
    if (state.inVerbatimAt) {
      out += ch
      if (ch === '"' && next === '"') {
        out += line[++i]
      } else if (ch === '"') {
        state.inVerbatimAt = false
      }
      continue
    }

    // 2. Inside multi-line raw hash string (Rust r#"..."#)
    if (state.inRawHashHashes !== null) {
      out += ch
      if (ch === '"') {
        let hashes = 0
        while (hashes < state.inRawHashHashes && line[i + 1 + hashes] === '#') {
          hashes++
        }
        if (hashes === state.inRawHashHashes) {
          out += '#'.repeat(hashes)
          i += hashes
          state.inRawHashHashes = null
        }
      }
      continue
    }

    // 3. Inside PostgreSQL dollar-quoted string ($$...$$ or $tag$...$tag$)
    if (state.inDollarQuote !== null) {
      if (matchesAt(line, i, state.inDollarQuote)) {
        out += state.inDollarQuote
        i += state.inDollarQuote.length - 1
        state.inDollarQuote = null
      } else {
        out += ch
      }
      continue
    }

    // 4. Inside triple-quoted string (Python/Java/Kotlin/Scala/Elixir)
    if (state.inTripleQuote !== null) {
      if (ch === '\\' && i + 1 < line.length) {
        out += ch + line[++i]
        continue
      }
      if (matchesAt(line, i, state.inTripleQuote)) {
        out += state.inTripleQuote
        i += 2
        state.inTripleQuote = null
      } else {
        out += ch
      }
      continue
    }

    // 5. Inside JS/TS template literal or Go raw backtick string (multi-line state!)
    if (state.inTemplate) {
      out += ch
      // Go raw backtick strings do NOT interpret backslashes as escapes
      if (profile.id === 'js_ts' && ch === '\\' && i + 1 < line.length) {
        out += line[++i]
      } else if (ch === '`') {
        state.inTemplate = false
      }
      continue
    }

    // 6. Inside regex literal (JS/TS)
    if (inRegex) {
      out += ch
      if (ch === '\\' && i + 1 < line.length) {
        out += line[++i]
      } else if (ch === '[') {
        inRegexClass = true
      } else if (ch === ']') {
        inRegexClass = false
      } else if (ch === '/' && !inRegexClass) {
        inRegex = false
      }
      continue
    }

    // 7. Inside single-quoted string
    if (inSingle) {
      out += ch
      if (profile.doubledSingleQuoteEscape && ch === "'" && next === "'") {
        out += line[++i]
      } else if (!profile.doubledSingleQuoteEscape && ch === '\\' && i + 1 < line.length) {
        out += line[++i]
      } else if (ch === "'") {
        inSingle = false
      }
      continue
    }

    // 8. Inside double-quoted string
    if (inDouble) {
      out += ch
      if (ch === '\\' && i + 1 < line.length) {
        out += line[++i]
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }

    // 9. Not inside any string/comment — detect comment openers first!
    if (bc && matchesAt(line, i, bc.open)) {
      state.blockDepth = 1
      i += bc.open.length - 1
      continue
    }

    let hitLineComment = false
    for (const lc of profile.lineComments) {
      if (matchesAt(line, i, lc)) {
        // Preserve URL schemes like http://, https://, file://, postgres://, ws://
        if (lc === '//' && i > 0 && line[i - 1] === ':') {
          out += '//'
          i += 1
          hitLineComment = false
          break
        }
        // Preserve shebangs like #!/usr/bin/env python3
        if (lc === '#' && next === '!' && i === 0) {
          out += ch
          break
        }
        // Preserve PHP 8 attributes like #[Route('/api')]
        if (lc === '#' && profile.id === 'php' && next === '[') {
          out += ch
          break
        }
        hitLineComment = true
        break
      }
    }
    if (hitLineComment) break

    // Avoid re-matching a URL `//` or shebang `#!` as a new token
    if (ch === '/' && next === '/' && i > 0 && line[i - 1] === ':') {
      continue
    }
    if (ch === '#' && next === '!' && i === 0 && profile.lineComments.includes('#')) {
      continue
    }
    if (ch === '#' && next === '[' && profile.id === 'php') {
      continue
    }

    // 10. Detect Rust raw hash strings: r#"..."# or br#"..."#
    if (
      profile.supportsRawHashStrings &&
      (ch === 'r' || (ch === 'b' && next === 'r')) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))
    ) {
      let j = ch === 'b' ? i + 2 : i + 1
      let hashes = 0
      while (line[j] === '#') {
        hashes++
        j++
      }
      if (line[j] === '"') {
        state.inRawHashHashes = hashes
        out += line.slice(i, j + 1)
        i = j
        continue
      }
    }

    // 10b. Detect C++ raw string literal: R"delim(
    if (
      profile.supportsCppRawString &&
      ch === 'R' &&
      next === '"' &&
      (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))
    ) {
      const rm = line.slice(i).match(/^R"([^\s()\\]{0,16})\(/)
      if (rm) {
        state.inCppRawDelim = rm[1]
        out += rm[0]
        i += rm[0].length - 1
        continue
      }
    }

    // 10c. Detect PHP heredoc/nowdoc: <<<TAG, <<<'TAG', <<<"TAG"
    if (profile.supportsPhpHeredoc && ch === '<' && matchesAt(line, i, '<<<')) {
      const hm = line.slice(i).match(/^<<<[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*$/)
      if (hm) {
        state.inHeredocTag = hm[2]
        out += hm[0]
        break
      }
    }

    // 10d. Detect C# verbatim string: @"..." (also $@"..." / @$"...")
    if (profile.supportsVerbatimAtString && ch === '@' && next === '"') {
      state.inVerbatimAt = true
      out += '@"'
      i += 1
      continue
    }

    // 11. Detect PostgreSQL dollar-quoted strings: $$ or $tag$
    if (profile.supportsDollarQuote && ch === '$') {
      const dm = line.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/)
      if (dm) {
        state.inDollarQuote = dm[0]
        out += dm[0]
        i += dm[0].length - 1
        continue
      }
    }

    // 12. Detect triple-quoted strings (before single/double quote)
    if (profile.supportsTripleQuotes && (ch === '"' || ch === "'")) {
      const triple = ch === '"' ? '"""' : "'''"
      if (matchesAt(line, i, triple)) {
        state.inTripleQuote = triple
        out += triple
        i += 2
        continue
      }
    }

    // 13. Detect JS/TS regex literals
    if (profile.supportsRegexLiterals && ch === '/' && isLikelyRegexStart(line, i)) {
      inRegex = true
      inRegexClass = false
      out += ch
      continue
    }

    // 14. Detect quotes / backticks / Rust lifetimes
    if (ch === "'") {
      if (profile.supportsLifetimes && isRustLifetimeAt(line, i)) {
        out += ch
        continue
      }
      if (profile.supportsSingleQuoteStrings) {
        inSingle = true
      }
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '`' && profile.supportsBacktick) {
      state.inTemplate = true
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
  /^\s*(?:(?:export\s+(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum)\b)|(?:async\s+)?function\b|class\b|interface\b|struct\b|trait\b|impl\b|enum\b|package\b|module\b|(?:async\s+)?def\b|defmodule\b|func\b|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|mod|const|static|type)\b|fn\b|const\b|let\b|var\b|CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|FUNCTION|VIEW|TRIGGER|INDEX)\b|if\s+__name__|@[A-Za-z_][\w.]*\.(?:get|post|put|patch|delete|route)|(?:router|app)\.(?:get|post|put|patch|delete|use)\b|module\.exports\b)/i

const IMPORT_START_RE =
  /^\s*(?:import(?:\s+type)?\s+(?!\s*\()|import\s*\(\s*$|from\s+[A-Za-z0-9_.]+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s+(?:crate|self|super|std|[a-z_]\w*)::|using\s+(?:static\s+)?[A-Za-z_][\w.]*\s*;|#include\s*[<"][^>"]+[>"])/

function countUnquotedDelims(
  line: string,
  open: string,
  close: string,
  profile: LanguageProfile
): number {
  let delta = 0
  let inSingle = false
  let inDouble = false
  let inTick = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inSingle) {
      if (profile.doubledSingleQuoteEscape && ch === "'" && line[i + 1] === "'") i++
      else if (!profile.doubledSingleQuoteEscape && ch === '\\') i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\') i++
      else if (ch === '"') inDouble = false
      continue
    }
    if (inTick) {
      if (profile.id === 'js_ts' && ch === '\\') i++
      else if (ch === '`') inTick = false
      continue
    }
    // Respect profile line comments
    let hitLineComment = false
    for (const lc of profile.lineComments) {
      if (matchesAt(line, i, lc)) {
        if (lc === '//' && i > 0 && line[i - 1] === ':') break
        hitLineComment = true
        break
      }
    }
    if (hitLineComment) break

    if (ch === "'") {
      if (profile.supportsLifetimes && isRustLifetimeAt(line, i)) continue
      if (profile.supportsSingleQuoteStrings) inSingle = true
      continue
    }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`' && profile.supportsBacktick) { inTick = true; continue }
    if (ch === open) delta++
    else if (ch === close) delta--
  }
  return delta
}

function detectImportOpenKind(
  cleanLine: string,
  profile: LanguageProfile
): MultiLineImportKind {
  const trimmed = cleanLine.trimEnd()
  // Dynamic import() call expression is code, not a static import header
  if (/^\s*(?:const|let|var|return|await)\b/.test(cleanLine)) return 'none'
  if (trimmed.endsWith('\\')) return 'backslash'
  if (countUnquotedDelims(cleanLine, '{', '}', profile) > 0) return 'brace'
  if (countUnquotedDelims(cleanLine, '(', ')', profile) > 0) return 'paren'
  return 'none'
}

function formatCondensedLine(prefix: string, lineNum: number, content: string): string {
  // Tight `+123: code` saves 1 token/line vs `+ 123: code` while keeping BPE leading space intact.
  const lead = content.startsWith(' ') || content === '' ? '' : ' '
  return prefix === '+'
    ? `+${lineNum}:${lead}${content}`
    : ` ${lineNum}:${lead}${content}`
}

function runCondense(
  lines: string[],
  startLine: number,
  profile: LanguageProfile,
  stripComments: boolean
): {output: string; stuckInMultiLine: boolean; inputCodeLines: number; outputCodeLines: number} {
  let newLine = startLine
  const unifiedLines: string[] = []
  let importLines: string[] = []
  const lexerState = createLexerState()
  let multiLineImportKind: MultiLineImportKind = 'none'
  let delimDepth = 0
  let inputCodeLines = 0
  let outputCodeLines = 0

  const flushImports = () => {
    if (importLines.length > 0) {
      if (importLines.length > 5) {
        unifiedLines.push(
          ` // [... ${importLines.length} lines of standard imports collapsed for review ...]`
        )
        outputCodeLines += importLines.length
      } else {
        unifiedLines.push(...importLines)
        outputCodeLines += importLines.length
      }
      importLines = []
    }
  }

  for (const line of lines) {
    if (line === '') continue
    const prefix = line.charAt(0)
    const contentLine = line.substring(1)

    if (prefix === '+' || prefix === ' ') {
      if (contentLine.trim().length > 0) inputCodeLines++
      const cleanContent = stripComments
        ? stripCommentsSafely(contentLine, lexerState, profile)
        : contentLine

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
        importLines.push(formatCondensedLine(prefix, newLine, contentLine))
        if (multiLineImportKind === 'brace') {
          delimDepth += countUnquotedDelims(cleanContent, '{', '}', profile)
          if (delimDepth <= 0) {
            multiLineImportKind = 'none'
            delimDepth = 0
          }
        } else if (multiLineImportKind === 'paren') {
          delimDepth += countUnquotedDelims(cleanContent, '(', ')', profile)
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
        const openKind = detectImportOpenKind(cleanContent, profile)
        if (openKind === 'brace') {
          multiLineImportKind = 'brace'
          delimDepth = countUnquotedDelims(cleanContent, '{', '}', profile)
        } else if (openKind === 'paren') {
          multiLineImportKind = 'paren'
          delimDepth = countUnquotedDelims(cleanContent, '(', ')', profile)
        } else if (openKind === 'backslash') {
          multiLineImportKind = 'backslash'
        }
        importLines.push(formatCondensedLine(prefix, newLine, contentLine))
        newLine++
        continue
      }
      flushImports()

      if (cleanContent.trim().length === 0) {
        newLine++
        continue
      }
      unifiedLines.push(formatCondensedLine(prefix, newLine, cleanContent))
      outputCodeLines++
      newLine++
    } else if (prefix === '-') {
      flushImports()
      multiLineImportKind = 'none'
      delimDepth = 0
      const cleanContent = stripComments
        ? stripCommentsSafely(contentLine, lexerState, profile)
        : contentLine
      if (cleanContent.trim().length > 0) {
        unifiedLines.push(`-${cleanContent}`)
      }
    } else {
      flushImports()
      multiLineImportKind = 'none'
      delimDepth = 0
      unifiedLines.push(line)
    }
  }

  flushImports()
  const stuckInMultiLine =
    lexerState.blockDepth > 0 ||
    lexerState.inTemplate ||
    lexerState.inTripleQuote !== null ||
    lexerState.inDollarQuote !== null ||
    lexerState.inRawHashHashes !== null ||
    lexerState.inCppRawDelim !== null ||
    lexerState.inHeredocTag !== null ||
    lexerState.inVerbatimAt
  return {
    output: unifiedLines.join('\n'),
    stuckInMultiLine,
    inputCodeLines,
    outputCodeLines
  }
}

export const cleanAndCondenseHunk = (
  patch: string,
  filename?: string
): string | null => {
  const normalized = normalizeNewlines(patch)
  const hunkInfo = patchStartEndLine(normalized)
  if (hunkInfo == null) return null

  const lines = normalized.split('\n').slice(1)
  if (lines[lines.length - 1] === '') lines.pop()

  const profile = refineLanguageProfile(getLanguageProfile(filename), filename, lines)
  const firstPass = runCondense(
    lines,
    hunkInfo.newHunk.startLine,
    profile,
    profile.safeToStripComments
  )

  // Fail-safe anti-swallow guard: if comment/string state ended unclosed and
  // over 60% of real code lines vanished (or all code lines vanished on a tiny
  // hunk), re-emit verbatim without stripping comments.
  if (
    profile.safeToStripComments &&
    firstPass.stuckInMultiLine &&
    ((firstPass.inputCodeLines >= 2 &&
      firstPass.outputCodeLines < firstPass.inputCodeLines * 0.4) ||
      (firstPass.inputCodeLines >= 1 && firstPass.outputCodeLines === 0))
  ) {
    return runCondense(lines, hunkInfo.newHunk.startLine, profile, false).output
  }

  return firstPass.output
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
    /\b(if|else|for|while|switch|case|break|return|throw|try|catch|finally|async|await|function|class|const|let|var|def|func|fn|pub)\b/,
    /[\+\-\*\/\=\!\&\|\>\<]=?/,
    /\b(true|false|null|undefined|nil|None)\b/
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
