import * as path from 'path'
import {spawnSync} from 'child_process'
import {Project, SyntaxKind} from 'ts-morph'
import {prixExec, quote} from '../utils'
import {normalizeNewlines} from '../boundary-utils'

const info: (msg: string) => void = console.log
const warning: (msg: string) => void = console.warn
const escapeRegex = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const applyFixToFile = (
  originalContent: string,
  fix: string,
  startLine: number,
  endLine: number
): string => {
  const lines = normalizeNewlines(originalContent).split('\n')
  const startIndex = Math.max(0, startLine - 1)
  const endIndex = Math.min(lines.length - 1, endLine - 1)
  return [
    ...lines.slice(0, startIndex),
    ...normalizeNewlines(fix).split('\n'),
    ...lines.slice(endIndex + 1)
  ].join('\n')
}

export const extractOriginalCode = (
  fileContent: string,
  startLine: number,
  endLine: number
): string => {
  if (!fileContent) return ''
  const lines = normalizeNewlines(fileContent).split('\n')
  return lines
    .slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine))
    .join('\n')
}

const safeGetDiagnosticCode = (diagnostic: any): number | null => {
  if (!diagnostic || typeof diagnostic !== 'object') return null
  try {
    const code = diagnostic.getCode?.()
    return typeof code === 'number' ? code : null
  } catch {
    return null
  }
}

const safeGetDiagnosticMessage = (diagnostic: any): string => {
  if (!diagnostic || typeof diagnostic !== 'object') return 'Unknown error'
  try {
    const msg = diagnostic.getMessageText?.()
    return typeof msg === 'string' ? msg : 'Unknown error'
  } catch {
    return 'Unknown error'
  }
}

const SYNTAX_CODES = [
  1002, 1005, 1009, 1014, 1110, 1126, 1160, 1161, 1185, 1434, 1704, 1803
]

export const validateRemedyAST = (
  filename: string,
  remedyCode: string,
  project: Project,
  originalContent?: string,
  startLine?: number,
  endLine?: number
): {
  valid: boolean
  error?: string
  mergedContent?: string
  confidence: 'strong' | 'partial' | 'failed'
} => {
  const ext = path.extname(filename).toLowerCase()
  if (ext === '.py') {
    return validatePythonRemedy(remedyCode, originalContent, startLine, endLine)
  }
  if (!['.ts', '.js', '.tsx', '.jsx'].includes(ext)) {
    return validateGenericRemedy(
      remedyCode,
      originalContent,
      startLine,
      endLine
    )
  }
  if (originalContent && startLine !== undefined && endLine !== undefined) {
    return validateFullFileAST(
      filename,
      remedyCode,
      project,
      originalContent,
      startLine,
      endLine
    )
  }
  return validateSnippetAST(filename, remedyCode, project)
}

const validateFullFileAST = (
  filename: string,
  remedyCode: string,
  project: Project,
  originalContent: string,
  startLine: number,
  endLine: number
): {
  valid: boolean
  error?: string
  mergedContent?: string
  confidence: 'strong' | 'partial' | 'failed'
} => {
  const mergedContent = applyFixToFile(
    originalContent,
    remedyCode,
    startLine,
    endLine
  )

  try {
    const tempFile = `__val_ast_${Date.now()}_${path.basename(filename)}`
    const sourceFile = project.createSourceFile(tempFile, mergedContent, {
      overwrite: true
    })
    const diagnostics = sourceFile.getPreEmitDiagnostics()
    project.removeSourceFile(sourceFile)

    if (Array.isArray(diagnostics)) {
      const syntaxErrors: string[] = []
      for (const d of diagnostics) {
        const code = typeof d.getCode === 'function' ? d.getCode() : null
        if (code !== null && SYNTAX_CODES.includes(code)) {
          const msg =
            typeof d.getMessageText === 'function'
              ? d.getMessageText().toString()
              : ''
          if (msg) syntaxErrors.push(msg)
        }
      }
      if (syntaxErrors.length > 0) {
        return {
          valid: false,
          mergedContent,
          error: `Syntax errors: ${syntaxErrors.join('; ')}`,
          confidence: 'failed'
        }
      }
    }
    return {valid: true, mergedContent, confidence: 'strong'}
  } catch (e: any) {
    info(`AST validation fell back to basic: ${e.message}`)
    return {valid: true, mergedContent, confidence: 'partial'}
  }
}

const validateSnippetAST = (
  filename: string,
  remedyCode: string,
  project: Project
): {
  valid: boolean
  error?: string
  confidence: 'strong' | 'partial' | 'failed'
} => {
  const tempFile = `__val_remedy_${Date.now()}_${path.basename(filename)}`
  let sourceFile: any = null

  try {
    sourceFile = project.createSourceFile(tempFile, remedyCode, {
      overwrite: true
    })
    if (!sourceFile) {
      return {
        valid: false,
        error: 'Failed to create snippet source file',
        confidence: 'failed'
      }
    }

    const diagnostics = sourceFile.getPreEmitDiagnostics()
    if (!Array.isArray(diagnostics)) {
      return {valid: true, confidence: 'partial'}
    }

    const syntaxErrors: string[] = []
    for (const d of diagnostics) {
      const code = safeGetDiagnosticCode(d)
      if (code === null || !SYNTAX_CODES.includes(code)) continue
      const msg = safeGetDiagnosticMessage(d)
      if (msg) syntaxErrors.push(msg)
      if (syntaxErrors.length >= 2) break
    }

    if (syntaxErrors.length > 0) {
      return {
        valid: false,
        error: `Syntax errors: ${syntaxErrors.join('; ')}`,
        confidence: 'failed'
      }
    }
    return {valid: true, confidence: 'partial'}
  } catch (e: any) {
    warning(`Snippet validation exception (guarded): ${e.message}`)
    return {
      valid: false,
      error: `Validation failed: ${e.message}`,
      confidence: 'failed'
    }
  } finally {
    if (sourceFile) {
      try {
        project.removeSourceFile(sourceFile)
      } catch {}
    }
  }
}

const validatePythonRemedy = (
  remedyCode: string,
  originalContent?: string,
  startLine?: number,
  endLine?: number
): {
  valid: boolean
  error?: string
  mergedContent?: string
  confidence: 'strong' | 'partial' | 'failed'
} => {
  try {
    const lines = remedyCode.split('\n')
    const indentStack: number[] = [0]

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const stripped = line.trim()
      if (!stripped || stripped.startsWith('#')) continue

      const currentIndent = line.match(/^(\s*)/)?.[1].length || 0
      const prevIndent = indentStack[indentStack.length - 1]

      if (currentIndent > prevIndent) {
        const prevLine = lines[i - 1]?.trim() || ''
        const blockStarters = [
          'if',
          'else',
          'elif',
          'for',
          'while',
          'def',
          'class',
          'try',
          'except',
          'finally',
          'with'
        ]
        const startsBlock =
          blockStarters.some(s => prevLine.startsWith(s)) ||
          prevLine.endsWith(':')
        if (!startsBlock) {
          return {
            valid: false,
            error: `Line ${i + 1}: Invalid indentation increase without block starter`,
            confidence: 'failed'
          }
        }
        indentStack.push(currentIndent)
      } else if (currentIndent < prevIndent) {
        while (
          indentStack.length > 1 &&
          indentStack[indentStack.length - 1] > currentIndent
        ) {
          indentStack.pop()
        }
        if (indentStack[indentStack.length - 1] !== currentIndent) {
          return {
            valid: false,
            error: `Line ${i + 1}: Inconsistent indentation (dedent doesn't match any outer level)`,
            confidence: 'failed'
          }
        }
      }

      if (/\bdef\s+\d/.test(stripped)) {
        return {
          valid: false,
          error: `Line ${i + 1}: Invalid function name (cannot start with number)`,
          confidence: 'failed'
        }
      }
    }

    const brackets: Record<string, string> = {'(': ')', '[': ']', '{': '}'}
    const stack: string[] = []
    let inString: string | null = null

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      for (let j = 0; j < line.length; j++) {
        const char = line[j]
        const prevChar = j > 0 ? line[j - 1] : ''
        if (!inString && (char === '"' || char === "'") && prevChar !== '\\') {
          inString = char
        } else if (inString === char && prevChar !== '\\') {
          inString = null
        }
        if (!inString) {
          if (brackets[char]) stack.push(brackets[char])
          else if (char === ')' || char === ']' || char === '}') {
            if (stack.length === 0 || stack.pop() !== char) {
              return {
                valid: false,
                error: `Line ${i + 1}: Mismatched bracket '${char}'`,
                confidence: 'failed'
              }
            }
          }
        }
      }
    }

    if (stack.length > 0) {
      return {
        valid: false,
        error: `Unclosed bracket: '${stack.pop()}'`,
        confidence: 'failed'
      }
    }

    if (originalContent && startLine !== undefined && endLine !== undefined) {
      return {
        valid: true,
        mergedContent: applyFixToFile(
          originalContent,
          remedyCode,
          startLine,
          endLine
        ),
        confidence: 'strong'
      }
    }
    return {valid: true, confidence: 'partial'}
  } catch (e: any) {
    return {
      valid: false,
      error: `Python validation error: ${e.message}`,
      confidence: 'failed'
    }
  }
}

const validateGenericRemedy = (
  remedyCode: string,
  originalContent?: string,
  startLine?: number,
  endLine?: number
): {
  valid: boolean
  error?: string
  mergedContent?: string
  confidence: 'strong' | 'partial' | 'failed'
} => {
  const lines = remedyCode.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const openCount = (line.match(/[\[\({]/g) || []).length
    const closeCount = (line.match(/[\]\)}]/g) || []).length
    if (Math.abs(openCount - closeCount) > 2) {
      return {
        valid: false,
        error: `Line ${i + 1}: Unmatched brackets detected`,
        confidence: 'partial'
      }
    }
  }

  if (/\bded\b/.test(remedyCode)) {
    return {
      valid: false,
      error: "Invalid token 'ded' detected (likely typo)",
      confidence: 'failed'
    }
  }

  if (originalContent && startLine !== undefined && endLine !== undefined) {
    return {
      valid: true,
      mergedContent: applyFixToFile(
        originalContent,
        remedyCode,
        startLine,
        endLine
      ),
      confidence: 'partial'
    }
  }
  return {valid: true, confidence: 'partial'}
}

export const findExports = (
  filename: string,
  content: string,
  project: Project
): string[] => {
  if (filename.endsWith('.py')) {
    const pyRegex = /^\s*(?:def|class)\s+([a-zA-Z0-9_$]+)/gm
    const exports: string[] = []
    let match
    while ((match = pyRegex.exec(content)) !== null) exports.push(match[1])
    return exports
  }

  if (filename.endsWith('.go')) {
    const goRegex = /^\s*(?:func|type|const|var)\s+([A-Z][a-zA-Z0-9_$]*)/gm
    const exports: string[] = []
    let match
    while ((match = goRegex.exec(content)) !== null) exports.push(match[1])
    return exports
  }

  if (
    !filename.endsWith('.ts') &&
    !filename.endsWith('.tsx') &&
    !filename.endsWith('.js') &&
    !filename.endsWith('.jsx')
  ) {
    const exportRegex =
      /export\s+(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+([a-zA-Z0-9_$]+)/g
    const exports: string[] = []
    let match
    while ((match = exportRegex.exec(content)) !== null) exports.push(match[1])
    return exports
  }

  try {
    const sourceFile = project.createSourceFile(filename, content, {
      overwrite: true
    })
    const exports: string[] = []
    sourceFile.getExportedDeclarations().forEach((_decl, name) => {
      exports.push(name)
    })
    return exports
  } catch (e) {
    info(`ts-morph failed for ${filename}: ${e}`)
    return []
  }
}

export const generateImpactMap = async (
  filesAndChanges: Array<
    [string, string, string, Array<[number, number, string]>]
  >,
  project: Project
): Promise<string> => {
  const impactedModules: Record<string, {usages: string[]; type: string}> = {}

  for (const [filename, content] of filesAndChanges) {
    const exports = findExports(filename, content, project)
    for (const exp of exports) {
      try {
        if (filename.endsWith('.ts') || filename.endsWith('.js')) {
          const sourceFile =
            project.getSourceFile(filename) ||
            project.createSourceFile(filename, content, {overwrite: true})
          const declarations = sourceFile
            .getDescendantsOfKind(SyntaxKind.Identifier)
            .filter(id => id.getText() === exp)

          for (const decl of declarations) {
            const sym = decl.getSymbol()
            if (sym) {
              const nodes = sym.getDeclarations()
              const refs =
                nodes.length > 0 ? (nodes[0] as any).findReferences() || [] : []
              for (const refEntry of refs) {
                for (const ref of refEntry.getReferences()) {
                  const refPath = ref.getSourceFile().getFilePath()
                  if (
                    !refPath.includes(filename) &&
                    !refPath.includes('node_modules')
                  ) {
                    if (!impactedModules[filename]) {
                      impactedModules[filename] = {
                        usages: [],
                        type: 'AST API/Ref Change'
                      }
                    }
                    impactedModules[filename].usages.push(refPath)
                  }
                }
              }
            }
          }
        } else {
          const safeExp = escapeRegex(exp)
          const pattern = `import.*${safeExp}|require.*${safeExp}|${safeExp}\\.`
          const grepProc = spawnSync(
            'git',
            ['grep', '-lE', pattern, '--', '.', `:(exclude)${filename}`],
            {encoding: 'utf8'}
          )
          const grepResult =
            grepProc.status === 0 && typeof grepProc.stdout === 'string'
              ? grepProc.stdout
              : ''
          const usages = grepResult.split('\n').filter(f => f.trim() !== '')
          if (usages.length > 0) {
            if (!impactedModules[filename]) {
              impactedModules[filename] = {
                usages: [],
                type: 'Heuristic Usage Detect'
              }
            }
            impactedModules[filename].usages = [
              ...new Set([...impactedModules[filename].usages, ...usages])
            ]
          }
        }
      } catch {}
    }
  }

  if (Object.keys(impactedModules).length === 0) {
    return '> No significant downstream impact detected for the changed symbols.'
  }

  let mermaid = 'graph TD\n'
  mermaid += '  subgraph "Changed Files"\n'
  for (const mod of Object.keys(impactedModules)) {
    const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_')
    mermaid += `    ${safeMod}["${mod}"]\n`
  }
  mermaid += '  end\n'

  mermaid += '  subgraph "Impacted Modules"\n'
  for (const [mod, data] of Object.entries(impactedModules)) {
    const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_')
    const uniqueUsages = [...new Set(data.usages)]
    uniqueUsages.slice(0, 5).forEach(u => {
      const safeU = u.replace(/[^a-zA-Z0-9]/g, '_')
      mermaid += `    ${safeU}["${u}"]\n`
      mermaid += `    ${safeMod} -- "${data.type}" --> ${safeU}\n`
      if (
        mod.toLowerCase().includes('controller') &&
        (u.toLowerCase().includes('db') ||
          u.toLowerCase().includes('repository'))
      ) {
        mermaid += `    ${safeU} -- "❌ VIOLATION: Controller to DB" --> ${safeMod}\n`
      }
    })
    if (uniqueUsages.length > 5) {
      const moreId = `more_${safeMod}`
      mermaid += `    ${moreId}["... and ${uniqueUsages.length - 5} more"]\n`
      mermaid += `    ${safeMod} -.-> ${moreId}\n`
    }
  }
  mermaid += '  end\n'

  return `\n<details>\n<summary>Visual Impact Graph (Mermaid)</summary>\n\n\`\`\`mermaid\n${mermaid}\`\`\`\n\n</details>\n`
}
