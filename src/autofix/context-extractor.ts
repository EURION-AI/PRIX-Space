/**
 * Context Extractor for AI Autofix
 * 
 * Extracts localized code context around issues WITHOUT sending entire files.
 * Goal: 200-800 token context instead of 59k tokens.
 */

import * as fs from 'fs'
import * as path from 'path'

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

/**
 * Extract localized context for an issue
 * Returns minimal but sufficient context for LLM to generate a fix
 */
export function extractIssueContext(
  workingDir: string,
  location: IssueLocation
): ExtractedContext | null {
  const absPath = path.resolve(workingDir, location.filename)
  
  if (!fs.existsSync(absPath)) {
    console.error(`[CONTEXT] File not found: ${absPath}`)
    return null
  }

  try {
    const content = fs.readFileSync(absPath, 'utf8')
    const lines = content.split('\n')
    const language = detectLanguage(absPath)

    // 1. Extract target lines (the problematic code)
    const targetStart = Math.max(0, location.startLine - 1)
    const targetEnd = Math.min(lines.length, location.endLine)
    const targetLines = lines.slice(targetStart, targetEnd).join('\n')

    // 2. Extract surrounding context (40 lines before/after)
    const contextStart = Math.max(0, location.startLine - 1 - CONTEXT_CONFIG.SURROUNDING_LINES)
    const contextEnd = Math.min(lines.length, location.endLine + CONTEXT_CONFIG.SURROUNDING_LINES)
    const surroundingContext = lines.slice(contextStart, contextEnd).join('\n')

    // 3. Try to identify containing function (for function-level replacement)
    const containingFunction = findContainingFunction(
      lines,
      location.startLine,
      language
    )

    // 4. Extract imports (critical for type resolution)
    const imports = language === 'typescript' || language === 'javascript' 
      ? extractImports(lines)
      : undefined

    const context: ExtractedContext = {
      filename: location.filename,
      targetLines,
      surroundingContext,
      containingFunction,
      imports,
      language
    }

    // Log context size for monitoring
    const totalSize = JSON.stringify(context).length
    console.log(`[CONTEXT] Extracted ${totalSize} chars for ${location.filename}:${location.startLine}`)

    return context

  } catch (err: any) {
    console.error(`[CONTEXT] Failed to extract context: ${err.message}`)
    return null
  }
}

/**
 * Find the containing function for a given line
 * Enables function-level replacement instead of line-range patching
 */
function findContainingFunction(
  lines: string[],
  targetLine: number,
  language: string
): { name: string; startLine: number; endLine: number; code: string } | undefined {
  
  const functionPatterns: Record<string, RegExp> = {
    typescript: /^(?:export\s+)?(?:async\s+)?(?:function|const|let|var)\s+(\w+)|^(?:export\s+)?(?:async\s+)?(\w+)\s*\([^)]*\)\s*[:\{]|^\s*(\w+)\s*[=:]\s*(?:async\s*)?\([^)]*\)\s*=>/,
    javascript: /^(?:export\s+)?(?:async\s+)?(?:function|const|let|var)\s+(\w+)|^(?:export\s+)?(?:async\s+)?(\w+)\s*\([^)]*\)\s*[:\{]|^\s*(\w+)\s*[=:]\s*(?:async\s*)?\([^)]*\)\s*=>/,
    python: /^(?:async\s+)?def\s+(\w+)|^\s*(\w+)\s*=\s*(?:lambda|(?:async\s*)?def)/
  }

  const pattern = functionPatterns[language]
  if (!pattern) return undefined

  // Find function start (search backwards from target line)
  let functionStart = -1
  let functionName = ''

  for (let i = targetLine - 1; i >= 0; i--) {
    const line = lines[i]
    const match = line.match(pattern)
    
    if (match) {
      functionStart = i
      functionName = match[1] || match[2] || match[3] || 'anonymous'
      
      // For brace-based languages, find the function end
      if (language === 'typescript' || language === 'javascript') {
        let braceCount = 0
        let foundFirstBrace = false
        
        for (let j = i; j < lines.length && j < i + CONTEXT_CONFIG.MAX_FUNCTION_LINES; j++) {
          const checkLine = lines[j]
          
          // Count braces (count ALL braces in the line, including first line)
          for (const char of checkLine) {
            if (char === '{') {
              braceCount++
              foundFirstBrace = true
            } else if (char === '}') {
              braceCount--
            }
          }
          
          // Function ends when braces balance back to 0 after we've seen opening brace
          if (foundFirstBrace && braceCount === 0 && j > i) {
            const functionCode = lines.slice(i, j + 1).join('\n')
            return {
              name: functionName,
              startLine: i + 1, // 1-indexed
              endLine: j + 1,
              code: functionCode
            }
          }
        }
      }
      
      // For Python or if brace detection failed, use indentation
      if (language === 'python') {
        const baseIndent = line.match(/^(\s*)/)?.[1]?.length || 0
        for (let j = i + 1; j < lines.length && j < i + CONTEXT_CONFIG.MAX_FUNCTION_LINES; j++) {
          const checkLine = lines[j]
          const lineIndent = checkLine.match(/^(\s*)/)?.[1]?.length || 0
          
          // Empty lines or comments don't count
          if (checkLine.trim() === '' || checkLine.trim().startsWith('#')) continue
          
          // Function ends when we hit same or lower indentation
          if (lineIndent <= baseIndent && checkLine.trim()) {
            const functionCode = lines.slice(i, j).join('\n')
            return {
              name: functionName,
              startLine: i + 1,
              endLine: j,
              code: functionCode
            }
          }
        }
      }
      
      break
    }
  }

  return undefined
}

/**
 * Extract import statements for type resolution context
 */
function extractImports(lines: string[]): string[] {
  const imports: string[] = []
  
  for (const line of lines) {
    // TypeScript/JavaScript import patterns
    if (/^\s*import\s+/.test(line) || /^\s*export\s+.*\s+from\s+/.test(line)) {
      imports.push(line.trim())
    }
    // CommonJS require
    else if (/^\s*(?:const|let|var)\s+.*\s+=\s+require\s*\(/.test(line)) {
      imports.push(line.trim())
    }
    
    // Stop after we hit non-import code (imports are usually at top)
    if (imports.length > 0 && line.trim() && !line.startsWith('import') && !line.startsWith('//')) {
      // Continue a bit more for type imports
      if (!line.includes('from ') && !line.includes('require')) {
        break
      }
    }
  }
  
  return imports.slice(0, 20) // Cap at 20 imports
}

/**
 * Detect language from file extension
 */
function detectLanguage(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  
  const langMap: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.py': 'python',
    '.go': 'go',
    '.rs': 'rust',
    '.java': 'java',
    '.cpp': 'cpp',
    '.c': 'c',
    '.rb': 'ruby'
  }
  
  return langMap[ext] || 'unknown'
}

/**
 * Format context for LLM prompt
 * Returns a structured, token-efficient representation
 */
export function formatContextForLLM(context: ExtractedContext): string {
  const parts: string[] = []
  
  parts.push(`File: ${context.filename}`)
  parts.push(`Language: ${context.language}`)
  
  if (context.imports && context.imports.length > 0) {
    parts.push(`\nRelevant Imports:`)
    context.imports.forEach(imp => parts.push(imp))
  }
  
  if (context.containingFunction) {
    parts.push(`\nContaining Function: ${context.containingFunction.name}`)
    parts.push(`\n\`\`\`${context.language}`)
    parts.push(context.containingFunction.code)
    parts.push('```')
    
    // Highlight the specific problematic lines within the function
    const targetStart = context.containingFunction.startLine
    const issueStartInFunc = targetStart
    const issueEndInFunc = targetStart + context.targetLines.split('\n').length - 1
    parts.push(`\n[ISSUE LOCATION: lines ${issueStartInFunc}-${issueEndInFunc} within function]`)
  } else {
    // Fallback: show surrounding context
    parts.push(`\nCode Context:`)
    parts.push(`\n\`\`\`${context.language}`)
    parts.push(context.surroundingContext)
    parts.push('```')
    
    parts.push(`\n[ISSUE LOCATION: target code]`)
    parts.push(`\n\`\`\`${context.language}`)
    parts.push(context.targetLines)
    parts.push('```')
  }
  
  return parts.join('\n')
}
