/**
 * Compact cross-file PR context extractor.
 *
 * Uses sibling files already loaded in memory for the current PR (zero extra
 * GitHub API calls) so per-file reviews and the Pass-2 verifier can see the
 * actual definitions of imported/called helpers across JS/TS, Python, Go, Rust,
 * Java/Kotlin/C#, Ruby, PHP, Elixir, Zig, and other languages.
 *
 * Includes `createCrossFileIndex` to pre-index declarations once per PR
 * (O(total_lines) once instead of O(ids × total_lines) per file).
 */

import {normalizeNewlines, smartTruncateCode} from './boundary-utils'
import {getLanguageProfile} from './language-profiles'

export interface SiblingFile {
  filename: string
  content: string
}

export interface IndexedSibling {
  filename: string
  normPath: string
  noExt: string
  lines: string[]
  declLineByName: Map<string, number>
  headerLines: string[]
}

export type CrossFileIndex = IndexedSibling[]

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.(?:py|go)$|(?:^|\/)test_[^/]+\.py$|Tests?\.(?:java|kt|cs)$/i

const BUILTIN_NAMES = new Set([
  'if', 'for', 'while', 'switch', 'match', 'catch', 'return', 'throw', 'new',
  'typeof', 'instanceof', 'await', 'async', 'function', 'class', 'import',
  'export', 'from', 'require', 'const', 'let', 'var', 'true', 'false', 'null',
  'undefined', 'nil', 'None', 'True', 'False', 'self', 'this', 'super',
  'test', 'it', 'describe', 'expect', 'assert', 'beforeEach', 'afterEach',
  'beforeAll', 'afterAll', 'console', 'Math', 'Date', 'JSON', 'Object',
  'Array', 'String', 'Number', 'Boolean', 'Promise', 'Error', 'RegExp',
  'Map', 'Set', 'parseInt', 'parseFloat', 'setTimeout', 'clearTimeout',
  'encodeURIComponent', 'decodeURIComponent', 'fmt', 'len', 'cap', 'make',
  'append', 'println', 'print', 'Some', 'Ok', 'Err', 'Vec', 'Box'
])

/**
 * Match a top-level or member declaration line across popular languages and
 * return the declared symbol name, or null if not a declaration.
 */
function matchDeclarationName(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed) return null

  // JS / TS
  let m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/)
  if (m) return m[1]
  m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|type)\s+([A-Za-z_$][\w$]*)/)
  if (m) return m[1]
  m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/)
  if (m) return m[1]

  // Python / Ruby / Elixir
  m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)/)
  if (m) return m[1]
  m = trimmed.match(/^defmodule\s+([A-Za-z_][\w.]*)/)
  if (m) return m[1]

  // Go
  m = trimmed.match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[([]/)
  if (m) return m[1]
  m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/)
  if (m) return m[1]

  // Rust / Zig
  m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/)
  if (m) return m[1]
  m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod)\s+([A-Za-z_]\w*)/)
  if (m) return m[1]

  // Kotlin / Swift / PHP bare functions
  m = trimmed.match(
    /^(?:(?:public|private|protected|internal|override|open|suspend|inline|operator|tailrec|final|static|async)\s+)*(?:fun|function)\s+(?:<[^>]+>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/
  )
  if (m && !BUILTIN_NAMES.has(m[1])) return m[1]

  // Java / Kotlin / C# / C++ / Swift / Dart / PHP
  m = trimmed.match(
    /^(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized|suspend|inline|constexpr|extern|explicit)\s+)+(?:[\w:<>\[\]?,.&*]+\s+)+(?:[\w:]+::)?([A-Za-z_]\w*)\s*\(/
  )
  if (m && !BUILTIN_NAMES.has(m[1])) return m[1]

  // Lua
  m = trimmed.match(/^(?:local\s+)?function\s+(?:[\w.:]+[.:])?([A-Za-z_]\w*)\s*\(/)
  if (m) return m[1]

  // SQL
  m = trimmed.match(/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|TABLE|VIEW|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)/i)
  if (m) return m[1]

  return null
}

function getIndent(raw: string): number {
  let n = 0
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === ' ') n++
    else if (raw[i] === '\t') n += 4
    else break
  }
  return n
}

export function isTestFile(filename: string): boolean {
  return TEST_FILE_RE.test(filename.replace(/\\/g, '/'))
}

function normalizePathNoExt(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\/+/, '')
  return norm
    .replace(/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|zig|ex|exs|lua|sql)$/i, '')
    .replace(/\/index$/i, '')
}

function resolveRelativeImport(fromFile: string, specifier: string): string {
  const fromNorm = fromFile.replace(/\\/g, '/')
  const dirParts = fromNorm.split('/').slice(0, -1)
  const specParts = specifier.replace(/\\/g, '/').split('/')
  const resolved = [...dirParts]
  for (const part of specParts) {
    if (!part || part === '.') continue
    if (part === '..') resolved.pop()
    else resolved.push(part)
  }
  return normalizePathNoExt(resolved.join('/'))
}

function extractRelativeImports(fromFile: string, source: string): Set<string> {
  const results = new Set<string>()
  const patterns = [
    /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g,
    /require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g
  ]
  for (const re of patterns) {
    let match: RegExpExecArray | null
    while ((match = re.exec(source)) !== null) {
      results.add(resolveRelativeImport(fromFile, match[1]))
    }
  }
  return results
}

function extractReferencedIdentifiers(source: string): Set<string> {
  const ids = new Set<string>()
  const re = /\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source)) !== null) {
    const name = match[1]
    if (!BUILTIN_NAMES.has(name)) {
      ids.add(name)
    }
  }
  // Named imports: JS/TS `{ a, b }`, Rust `use foo::{a, b}`
  const namedImportRe = /(?:import|const|let|var|use\s+[\w:]+::)\s*\{([^}]+)\}/g
  while ((match = namedImportRe.exec(source)) !== null) {
    for (const part of match[1].split(',')) {
      const cleaned = part
        .trim()
        .split(/\s+as\s+|\s*:\s*/)[0]
        .trim()
      if (cleaned && /^[A-Za-z_][A-Za-z0-9_]{2,}$/.test(cleaned) && !BUILTIN_NAMES.has(cleaned)) {
        ids.add(cleaned)
      }
    }
  }
  return ids
}

/**
 * Pre-index all sibling files once per PR so lookups are O(1) per symbol.
 */
export function createCrossFileIndex(siblings: SiblingFile[]): CrossFileIndex {
  const indexed: IndexedSibling[] = []
  for (const sib of siblings) {
    if (!sib.content) continue
    const normPath = sib.filename.replace(/\\/g, '/')
    const lines = normalizeNewlines(sib.content).split('\n')
    const declLineByName = new Map<string, number>()
    const headerLines: string[] = []
    for (let i = 0; i < lines.length; i++) {
      const name = matchDeclarationName(lines[i])
      if (name) {
        if (!declLineByName.has(name)) {
          declLineByName.set(name, i)
        }
        if (headerLines.length < 18) {
          headerLines.push(lines[i].trim())
        }
      }
    }
    indexed.push({
      filename: sib.filename,
      normPath,
      noExt: normalizePathNoExt(normPath),
      lines,
      declLineByName,
      headerLines
    })
  }
  return indexed
}

function extractIndexedSnippet(
  sib: IndexedSibling,
  symbolName: string,
  maxLines = 40,
  maxChars = 1400
): string | null {
  const startIdx = sib.declLineByName.get(symbolName)
  if (startIdx === undefined) return null

  const profile = getLanguageProfile(sib.filename)
  const lines = sib.lines
  const baseIndent = getIndent(lines[startIdx])
  const collected: string[] = []
  let braceDepth = 0
  let sawBrace = false

  for (let i = startIdx; i < Math.min(lines.length, startIdx + maxLines); i++) {
    const line = lines[i]
    collected.push(line)

    if (profile.braceScoped) {
      for (const ch of line) {
        if (ch === '{') {
          braceDepth++
          sawBrace = true
        } else if (ch === '}') {
          braceDepth--
        }
      }
      if (sawBrace && braceDepth <= 0 && i > startIdx) {
        break
      }
    } else if (i > startIdx) {
      const trimmed = line.trim()
      if (trimmed && getIndent(line) <= baseIndent && !trimmed.startsWith('#')) {
        // Stop right before the next peer-level declaration/statement
        collected.pop()
        break
      }
    }
  }

  const snippet = collected.join('\n').trim()
  return smartTruncateCode(snippet, maxChars, '\n// ...truncated', sib.filename)
}

export function buildRelatedContext(
  filename: string,
  fileContent: string,
  patches: Array<[number, number, string]>,
  siblings: SiblingFile[],
  maxChars = Number(process.env.PRIX_CROSS_FILE_CONTEXT_CHARS || 6000),
  precomputedIndex?: CrossFileIndex
): string {
  if ((!precomputedIndex && (!siblings || siblings.length === 0)) || maxChars <= 0) {
    return ''
  }

  const index = precomputedIndex ?? createCrossFileIndex(siblings)
  if (index.length === 0) return ''

  const normCurrent = filename.replace(/\\/g, '/')
  const patchText = patches.map(p => p[2]).join('\n')
  const combinedSource = `${fileContent}\n${patchText}`

  const importedPaths = extractRelativeImports(normCurrent, combinedSource)
  const hunkReferencedIds = extractReferencedIdentifiers(patchText)
  const referencedIds = extractReferencedIdentifiers(combinedSource)

  if (importedPaths.size === 0 && referencedIds.size === 0) return ''

  // Prioritize changed-hunk identifiers before file-wide references
  const orderedIds = [
    ...hunkReferencedIds,
    ...[...referencedIds].filter(id => !hunkReferencedIds.has(id))
  ]

  const candidates: Array<{
    sib: IndexedSibling
    isImported: boolean
    hunkMatches: number
    snippets: string[]
  }> = []

  for (const sib of index) {
    if (sib.normPath === normCurrent) continue
    const isImported = importedPaths.has(sib.noExt)

    const snippets: string[] = []
    let hunkMatches = 0
    for (const id of orderedIds) {
      if (!sib.declLineByName.has(id)) continue
      const snip = extractIndexedSnippet(sib, id)
      if (snip) {
        snippets.push(snip)
        if (hunkReferencedIds.has(id)) hunkMatches++
      }
      if (snippets.length >= 6) break
    }

    if (!isImported && snippets.length === 0) continue
    candidates.push({sib, isImported, hunkMatches, snippets})
  }

  // Prioritize changed-hunk matches first, then directly imported siblings.
  candidates.sort(
    (a, b) =>
      b.hunkMatches - a.hunkMatches ||
      Number(b.isImported) - Number(a.isImported)
  )

  const blocks: string[] = []
  let usedChars = 0

  for (const {sib, snippets} of candidates) {
    const body =
      snippets.length > 0
        ? snippets.join('\n\n')
        : sib.headerLines.join('\n')
    if (!body) continue

    const block = `### ${sib.filename}\n\`\`\`\n${body}\n\`\`\``
    if (usedChars + block.length > maxChars) {
      const remaining = maxChars - usedChars
      if (remaining > 220) {
        const headerFooterOverhead = `### ${sib.filename}\n\`\`\`\n\n\`\`\``.length
        const safeBody = smartTruncateCode(
          body,
          Math.max(100, remaining - headerFooterOverhead),
          '\n// ...truncated',
          sib.filename
        )
        blocks.push(`### ${sib.filename}\n\`\`\`\n${safeBody}\n\`\`\``)
      }
      break
    }
    blocks.push(block)
    usedChars += block.length + 2
  }

  return blocks.join('\n\n')
}
