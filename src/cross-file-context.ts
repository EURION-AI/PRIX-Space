/**
 * Compact cross-file PR context extractor.
 *
 * Uses sibling files already loaded in memory for the current PR (zero extra
 * GitHub API calls) so per-file reviews and the Pass-2 verifier can see the
 * actual definitions of imported/called helpers — eliminating blind-spot false
 * positives like assuming a helper is case-sensitive in a test file.
 */

import {normalizeNewlines, smartTruncateCode} from './boundary-utils'

export interface SiblingFile {
  filename: string
  content: string
}

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.(?:py|go)$|(?:^|\/)test_[^/]+\.py$/i

const JS_BUILTIN_NAMES = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'throw',
  'new',
  'typeof',
  'instanceof',
  'await',
  'async',
  'function',
  'class',
  'import',
  'export',
  'from',
  'require',
  'const',
  'let',
  'var',
  'true',
  'false',
  'null',
  'undefined',
  'test',
  'it',
  'describe',
  'expect',
  'assert',
  'beforeEach',
  'afterEach',
  'beforeAll',
  'afterAll',
  'console',
  'Math',
  'Date',
  'JSON',
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'Promise',
  'Error',
  'RegExp',
  'Map',
  'Set',
  'parseInt',
  'parseFloat',
  'setTimeout',
  'clearTimeout',
  'encodeURIComponent',
  'decodeURIComponent'
])

export function isTestFile(filename: string): boolean {
  return TEST_FILE_RE.test(filename.replace(/\\/g, '/'))
}

function normalizePathNoExt(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\/+/, '')
  return norm.replace(/\.(?:[cm]?[jt]sx?|py|go)$/i, '').replace(/\/index$/i, '')
}

function resolveRelativeImport(fromFile: string, specifier: string): string {
  const fromNorm = fromFile.replace(/\\/g, '/')
  const dirParts = fromNorm.split('/').slice(0, -1)
  const specParts = specifier.replace(/\\/g, '/').split('/')
  const resolved = [...dirParts]
  for (const part of specParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      resolved.pop()
    } else {
      resolved.push(part)
    }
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
    if (!JS_BUILTIN_NAMES.has(name)) {
      ids.add(name)
    }
  }
  // Also capture named imports like `const { foo, bar } = require(...)` or `import { foo } from ...`
  const namedImportRe = /(?:import|const|let|var)\s*\{([^}]+)\}/g
  while ((match = namedImportRe.exec(source)) !== null) {
    for (const part of match[1].split(',')) {
      const cleaned = part
        .trim()
        .split(/\s+as\s+|\s*:\s*/)[0]
        .trim()
      if (cleaned && /^[A-Za-z_][A-Za-z0-9_]{2,}$/.test(cleaned) && !JS_BUILTIN_NAMES.has(cleaned)) {
        ids.add(cleaned)
      }
    }
  }
  return ids
}

function extractSymbolSnippet(
  content: string,
  symbolName: string,
  maxLines = 40,
  maxChars = 1400
): string | null {
  const lines = normalizeNewlines(content).split('\n')
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const declRe = new RegExp(
    `^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\s+${escaped}\\b|(?:const|let|var)\\s+${escaped}\\s*=|class\\s+${escaped}\\b|def\\s+${escaped}\\b)`
  )

  const startIdx = lines.findIndex(line => declRe.test(line))
  if (startIdx === -1) return null

  const collected: string[] = []
  let braceDepth = 0
  let sawBrace = false
  for (let i = startIdx; i < Math.min(lines.length, startIdx + maxLines); i++) {
    const line = lines[i]
    collected.push(line)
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
  }

  const snippet = collected.join('\n').trim()
  return smartTruncateCode(snippet, maxChars, '\n// ...truncated')
}

function extractDeclarationHeaders(content: string, maxLines = 18): string {
  const declRe =
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+[A-Za-z_]\w*|class\s+[A-Za-z_]\w*|def\s+[A-Za-z_]\w*|(?:const|let|var)\s+[A-Za-z_]\w*\s*=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>)/
  return normalizeNewlines(content)
    .split('\n')
    .filter(line => declRe.test(line))
    .slice(0, maxLines)
    .map(l => l.trim())
    .join('\n')
}

export function buildRelatedContext(
  filename: string,
  fileContent: string,
  patches: Array<[number, number, string]>,
  siblings: SiblingFile[],
  maxChars = Number(process.env.PRIX_CROSS_FILE_CONTEXT_CHARS || 6000)
): string {
  if (!siblings || siblings.length === 0 || maxChars <= 0) return ''

  const normCurrent = filename.replace(/\\/g, '/')
  const patchText = patches.map(p => p[2]).join('\n')
  const combinedSource = `${fileContent}\n${patchText}`

  const importedPaths = extractRelativeImports(normCurrent, combinedSource)
  const hunkReferencedIds = extractReferencedIdentifiers(patchText)
  const referencedIds = extractReferencedIdentifiers(combinedSource)

  if (importedPaths.size === 0 && referencedIds.size === 0) return ''

  const candidates: Array<{
    sibling: SiblingFile
    isImported: boolean
    hunkMatches: number
    snippets: string[]
  }> = []

  for (const sib of siblings) {
    const normSib = sib.filename.replace(/\\/g, '/')
    if (normSib === normCurrent || !sib.content) continue

    const sibNoExt = normalizePathNoExt(normSib)
    const isImported = importedPaths.has(sibNoExt)

    // Prioritize identifiers actually referenced inside changed hunks before file-wide refs
    const orderedIds = [
      ...hunkReferencedIds,
      ...[...referencedIds].filter(id => !hunkReferencedIds.has(id))
    ]
    const snippets: string[] = []
    let hunkMatches = 0
    for (const id of orderedIds) {
      const snip = extractSymbolSnippet(sib.content, id)
      if (snip) {
        snippets.push(snip)
        if (hunkReferencedIds.has(id)) hunkMatches++
      }
      if (snippets.length >= 6) break
    }

    if (!isImported && snippets.length === 0) continue
    candidates.push({sibling: sib, isImported, hunkMatches, snippets})
  }

  // Prioritize changed-hunk matches first, then directly imported siblings.
  candidates.sort(
    (a, b) =>
      b.hunkMatches - a.hunkMatches ||
      Number(b.isImported) - Number(a.isImported)
  )

  const blocks: string[] = []
  let usedChars = 0

  for (const {sibling, snippets} of candidates) {
    const body =
      snippets.length > 0
        ? snippets.join('\n\n')
        : extractDeclarationHeaders(sibling.content)
    if (!body) continue

    const block = `### ${sibling.filename}\n\`\`\`\n${body}\n\`\`\``
    if (usedChars + block.length > maxChars) {
      const remaining = maxChars - usedChars
      if (remaining > 220) {
        const headerFooterOverhead = `### ${sibling.filename}\n\`\`\`\n\n\`\`\``.length
        const safeBody = smartTruncateCode(
          body,
          Math.max(100, remaining - headerFooterOverhead),
          '\n// ...truncated'
        )
        blocks.push(`### ${sibling.filename}\n\`\`\`\n${safeBody}\n\`\`\``)
      }
      break
    }
    blocks.push(block)
    usedChars += block.length + 2
  }

  return blocks.join('\n\n')
}
