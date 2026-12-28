/**
 * API-based Context Extractor for AI Autofix
 *
 * Uses GitHub Contents API instead of local filesystem.
 * No git clone required - faster, cheaper, more reliable.
 */

import {ApiCheckout, FileInfo} from '../api-checkout'
import {Project, SyntaxKind} from 'ts-morph'
import {clampLine, smartTruncateCode} from '../boundary-utils'
import {getLanguageProfile} from '../language-profiles'

export interface IssueLocation {
  filename: string
  startLine: number
  endLine: number
}

export interface ExtractedContext {
  filename: string
  targetLines: string
  surroundingContext: string
  containingFunction?: {
    name: string
    startLine: number
    endLine: number
    code: string
  }
  imports?: string[]
  language: string
}

// Configuration for context window sizes
const CONTEXT_CONFIG = {
  // Lines before/after the issue
  SURROUNDING_LINES: 40,
  // Max lines for containing function (if we can identify it)
  MAX_FUNCTION_LINES: 200,
  // Max total context size (approximate token limit)
  MAX_CONTEXT_CHARS: 4000
}

const EXT_LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.pyw': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.c': 'c',
  '.h': 'c',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.php': 'php',
  '.rb': 'ruby',
  '.swift': 'swift',
  '.scala': 'scala',
  '.sql': 'sql',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.sol': 'solidity',
  '.zig': 'zig',
  '.lua': 'lua',
  '.dart': 'dart',
  '.vue': 'vue',
  '.svelte': 'svelte'
}

export function detectLanguageFromFilename(filename: string): string {
  const lower = filename.toLowerCase()
  const dotIdx = lower.lastIndexOf('.')
  if (dotIdx !== -1) {
    const ext = lower.slice(dotIdx)
    if (EXT_LANGUAGE_MAP[ext]) return EXT_LANGUAGE_MAP[ext]
  }
  const profile = getLanguageProfile(filename)
  return profile.id === 'universal' ? 'unknown' : profile.id
}

/**
 * Extract localized context for an issue using GitHub API
 * Returns minimal but sufficient context for LLM to generate a fix
 */
export async function extractIssueContextAPI(
  apiCheckout: ApiCheckout,
  location: IssueLocation
): Promise<ExtractedContext | null> {
  try {
    // Get file content via API
    const file = await apiCheckout.getFile(location.filename)
    const lines = file.content.split('\n')

    // Detect language from file extension
    const language = detectLanguageFromFilename(location.filename)

    // Extract target lines
    const startIdx = Math.max(0, location.startLine - 1)
    const endIdx = Math.min(lines.length, location.endLine)
    const targetLines = lines.slice(startIdx, endIdx).join('\n')

    // Extract surrounding context
    const contextStart = Math.max(
      0,
      location.startLine - CONTEXT_CONFIG.SURROUNDING_LINES - 1
    )
    const contextEnd = Math.min(
      lines.length,
      location.endLine + CONTEXT_CONFIG.SURROUNDING_LINES
    )
    const surroundingLines = lines.slice(contextStart, contextEnd)
    const surroundingContext = surroundingLines.join('\n')

    // Extract imports (handles single-line and multi-line Go/TS/Python/Rust blocks in first 80 lines)
    const importLines: string[] = []
    let inImportBlock: 'go' | 'parens' | 'braces' | null = null
    for (let i = 0; i < Math.min(80, lines.length); i++) {
      const raw = lines[i]
      const line = raw.trim()
      if (inImportBlock) {
        importLines.push(raw)
        if (
          (inImportBlock === 'go' && line === ')') ||
          (inImportBlock === 'parens' && line.includes(')')) ||
          (inImportBlock === 'braces' && line.includes('}'))
        ) {
          inImportBlock = null
        }
        continue
      }
      if (
        line.startsWith('import ') ||
        line.startsWith('from ') ||
        line.startsWith('require(') ||
        line.startsWith('use ') ||
        line.startsWith('using ') ||
        line.startsWith('#include ') ||
        line.startsWith('package ')
      ) {
        importLines.push(raw)
        if (/^import\s*\($/.test(line)) {
          inImportBlock = 'go'
        } else if (
          (line.startsWith('from ') || line.startsWith('import ')) &&
          line.includes('(') &&
          !line.includes(')')
        ) {
          inImportBlock = 'parens'
        } else if (
          (line.startsWith('import ') || line.startsWith('use ')) &&
          line.includes('{') &&
          !line.includes('}')
        ) {
          inImportBlock = 'braces'
        }
      }
    }

    // Try to find containing function for context-aware autofix
    let containingFunction: ExtractedContext['containingFunction'] = undefined

    if (language === 'typescript' || language === 'javascript') {
      containingFunction = await findContainingFunctionAPI(
        file.content,
        location.startLine,
        location.filename
      )
    } else if (language === 'python') {
      containingFunction = findContainingFunctionPython(
        lines,
        location.startLine
      )
    } else if (getLanguageProfile(location.filename).braceScoped) {
      containingFunction = findContainingFunctionBraceBased(
        lines,
        location.startLine,
        language
      )
    }

    // Build context object
    const context: ExtractedContext = {
      filename: location.filename,
      targetLines,
      surroundingContext,
      containingFunction,
      imports: importLines,
      language
    }

    // Truncate if too large (boundary-safe, never cuts mid-function/mid-line)
    if (surroundingContext.length > CONTEXT_CONFIG.MAX_CONTEXT_CHARS) {
      console.log(
        `[CONTEXT] Truncating context from ${surroundingContext.length} to ${CONTEXT_CONFIG.MAX_CONTEXT_CHARS} chars`
      )
      context.surroundingContext = smartTruncateCode(
        surroundingContext,
        CONTEXT_CONFIG.MAX_CONTEXT_CHARS
      )
    }

    return context
  } catch (error) {
    console.error(
      `[CONTEXT] Failed to extract context for ${location.filename}:`,
      error
    )
    return null
  }
}

/**
 * Find containing function using ts-morph (API version)
 */
async function findContainingFunctionAPI(
  content: string,
  targetLine: number,
  filename: string = 'temp.ts'
): Promise<ExtractedContext['containingFunction']> {
  try {
    const project = new Project({useInMemoryFileSystem: true})
    const ext = filename.endsWith('.tsx')
      ? '.tsx'
      : filename.endsWith('.jsx')
        ? '.jsx'
        : filename.endsWith('.js') ||
            filename.endsWith('.mjs') ||
            filename.endsWith('.cjs')
          ? '.js'
          : '.ts'
    const sourceFile = project.createSourceFile(`temp${ext}`, content)

    // Convert 1-based line to character position safely (clamped to file line count)
    const safeLine = clampLine(targetLine, sourceFile.getEndLineNumber())
    const lineStartPos = sourceFile.compilerNode.getPositionOfLineAndCharacter(
      safeLine - 1,
      0
    )
    const node = sourceFile.getDescendantAtPos(lineStartPos)

    if (!node) return undefined

    // Find ancestor that is a function, method, class, or interface
    const parent = node.getFirstAncestor(
      a =>
        a.getKind() === SyntaxKind.FunctionDeclaration ||
        a.getKind() === SyntaxKind.MethodDeclaration ||
        a.getKind() === SyntaxKind.ClassDeclaration ||
        a.getKind() === SyntaxKind.InterfaceDeclaration ||
        a.getKind() === SyntaxKind.ArrowFunction ||
        a.getKind() === SyntaxKind.FunctionExpression
    )

    if (parent) {
      let name = 'anonymous'
      try {
        if ((parent as any).getName) {
          name = (parent as any).getName() || 'anonymous'
        }
      } catch {
        // Some nodes don't have getName
      }

      const startLine = parent.getStartLineNumber()
      const endLine = parent.getEndLineNumber()
      const code = parent.getText()

      // Limit function size to avoid token overflow
      if (endLine - startLine > CONTEXT_CONFIG.MAX_FUNCTION_LINES) {
        return undefined
      }

      return {
        name,
        startLine,
        endLine,
        code
      }
    } else {
      console.log(`[CONTEXT] No function ancestor found at line ${targetLine}`)
    }
  } catch (e) {
    console.error(
      `[CONTEXT] ts-morph parsing failed for file (content length: ${content.length}): ${e}`
    )
  }
  return undefined
}

/**
 * Find containing function in Python using regex + indentation
 * Ported from local context-extractor.ts for API-based extraction
 */
function findContainingFunctionPython(
  lines: string[],
  targetLine: number
): ExtractedContext['containingFunction'] {
  const pyRegex = /^\s*(?:async\s+)?def\s+(\w+)/
  let functionStart = -1
  let functionName = ''

  // Search backwards from target line to find function definition
  for (let i = targetLine - 1; i >= 0; i--) {
    const match = lines[i].match(pyRegex)
    if (match) {
      functionStart = i
      functionName = match[1] || 'anonymous'
      break
    }
  }

  if (functionStart === -1) return undefined

  // Find function end using indentation
  const baseIndent = lines[functionStart].match(/^(\s*)/)?.[1]?.length || 0
  const maxLines = Math.min(
    lines.length,
    functionStart + CONTEXT_CONFIG.MAX_FUNCTION_LINES
  )

  for (let j = functionStart + 1; j < maxLines; j++) {
    const checkLine = lines[j]
    // Skip empty lines and comments
    if (checkLine.trim() === '' || checkLine.trim().startsWith('#')) continue

    const lineIndent = checkLine.match(/^(\s*)/)?.[1]?.length || 0
    // Function ends when we hit same or lower indentation (non-empty, non-comment)
    if (lineIndent <= baseIndent && checkLine.trim()) {
      const functionCode = lines.slice(functionStart, j).join('\n')
      return {
        name: functionName,
        startLine: functionStart + 1,
        endLine: j,
        code: functionCode
      }
    }
  }

  // If we hit end of file, return everything from function start
  const functionCode = lines.slice(functionStart).join('\n')
  return {
    name: functionName,
    startLine: functionStart + 1,
    endLine: lines.length,
    code: functionCode
  }
}

/**
 * Find containing function for brace-scoped languages (Go, Rust, Java, Kotlin, C#, C/C++, PHP, Swift, Solidity, etc.)
 */
function findContainingFunctionBraceBased(
  lines: string[],
  targetLine: number,
  language: string
): ExtractedContext['containingFunction'] {
  const patterns: RegExp[] = [
    // Go: func (r *Recv) Name(...) ... {
    /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)\s*(?:\[[^\]]*\])?\s*\(/,
    // Rust: pub async fn name<...>(...)
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+|extern\s+(?:"[^"]*"\s+)?)*fn\s+(\w+)\s*(?:<|\()/,
    // Kotlin: fun name(...)
    /^\s*(?:(?:public|private|protected|internal|override|suspend|inline|open)\s+)*fun\s+(?:<[^>]*>\s*)?(?:\w+\.)?(\w+)\s*\(/,
    // PHP: function name(...)
    /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(\w+)\s*\(/,
    // Swift: func name(...)
    /^\s*(?:(?:public|private|internal|fileprivate|open|static|class|override|mutating)\s+)*func\s+(\w+)\s*(?:<|\()/,
    // Solidity: function name(...)
    /^\s*function\s+(\w+)\s*\(/,
    // Java / C# / C++ / C / Dart / Scala
    /^\s*(?:(?:public|private|protected|internal|static|final|virtual|override|async|inline|constexpr|explicit|synchronized|abstract|native|def)\s+)*(?:[\w:<>*&[\]?.,\s]+?)\s+(?:\w+::)?(\w+)\s*\([^;]*$/
  ]

  const skipKeywords = new Set([
    'if',
    'else',
    'for',
    'while',
    'switch',
    'catch',
    'do',
    'return',
    'new',
    'sizeof',
    'typeof',
    'match',
    'when',
    'synchronized',
    'using',
    'lock'
  ])

  const targetIdx = Math.max(0, Math.min(lines.length - 1, targetLine - 1))

  const countBraces = (line: string): number => {
    let delta = 0
    let inSingle = false
    let inDouble = false
    let inBacktick = false
    for (let k = 0; k < line.length; k++) {
      const ch = line[k]
      const next = line[k + 1]
      if (!inSingle && !inDouble && !inBacktick && ch === '/' && next === '/') {
        break
      }
      if (ch === '\\' && (inSingle || inDouble)) {
        k++
        continue
      }
      if (ch === "'" && !inDouble && !inBacktick) {
        if (language === 'rust' && next && /[A-Za-z_]/.test(next) && line[k + 2] !== "'") {
          continue
        }
        inSingle = !inSingle
        continue
      }
      if (ch === '"' && !inSingle && !inBacktick) {
        inDouble = !inDouble
        continue
      }
      if (ch === '`' && !inSingle && !inDouble && (language === 'go' || language === 'javascript' || language === 'typescript')) {
        inBacktick = !inBacktick
        continue
      }
      if (inSingle || inDouble || inBacktick) continue
      if (ch === '{') delta++
      else if (ch === '}') delta--
    }
    return delta
  }

  for (let i = targetIdx; i >= 0; i--) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue
    }

    let matchedName: string | null = null
    for (const re of patterns) {
      const m = line.match(re)
      if (m && m[1] && !skipKeywords.has(m[1])) {
        matchedName = m[1]
        break
      }
    }
    if (!matchedName) continue

    // Scan forward from declaration start to find its opening '{' and matching '}'
    let depth = 0
    let sawOpen = false
    let endIdx = -1
    const maxEnd = Math.min(lines.length, i + CONTEXT_CONFIG.MAX_FUNCTION_LINES)
    for (let j = i; j < maxEnd; j++) {
      const delta = countBraces(lines[j])
      if (!sawOpen && lines[j].includes('{')) {
        sawOpen = true
      }
      depth += delta
      if (sawOpen && depth <= 0) {
        endIdx = j
        break
      }
    }

    if (sawOpen && endIdx >= targetIdx) {
      return {
        name: matchedName,
        startLine: i + 1,
        endLine: endIdx + 1,
        code: lines.slice(i, endIdx + 1).join('\n')
      }
    }
  }

  return undefined
}

/**
 * Format context for LLM consumption
 */
export function formatContextForLLMAPI(context: ExtractedContext): string {
  const parts: string[] = []

  parts.push(`FILE: ${context.filename}`)
  parts.push(`LANGUAGE: ${context.language}`)
  parts.push('')

  if (context.imports && context.imports.length > 0) {
    parts.push('IMPORTS:')
    context.imports.forEach(imp => parts.push(imp))
    parts.push('')
  }

  if (context.containingFunction) {
    parts.push('CONTAINING FUNCTION:')
    parts.push(`Name: ${context.containingFunction.name}`)
    parts.push(
      `Lines: ${context.containingFunction.startLine}-${context.containingFunction.endLine}`
    )
    parts.push('')
    parts.push('```' + context.language)
    parts.push(context.containingFunction.code)
    parts.push('```')
    parts.push('')
  }

  parts.push('TARGET CODE (lines with issue):')
  parts.push('```' + context.language)
  parts.push(context.targetLines)
  parts.push('```')
  parts.push('')

  parts.push('SURROUNDING CONTEXT:')
  parts.push('```' + context.language)
  parts.push(context.surroundingContext)
  parts.push('```')

  return parts.join('\n')
}
