/**
 * API-based Patch Applicator for AI Autofix
 *
 * Applies patches using GitHub Contents API instead of local filesystem.
 * No git clone required - direct file modification via API.
 */

import {ApiCheckout} from '../api-checkout'
import {
  hasSearchReplaceBlocks,
  parseSearchReplaceBlocks,
  applySearchReplaceBlocks
} from './search-replace'

function getIndentation(line: string): string {
  const match = line.match(/^(\s*)/)
  return match ? match[1] : ''
}

function normalizeIndentation(newCode: string, referenceLine: string): string {
  const baseIndent = getIndentation(referenceLine)
  const lines = newCode.split('\n')

  let minIndent = Infinity
  for (const line of lines) {
    if (line.trim()) {
      const indent = getIndentation(line).length
      minIndent = Math.min(minIndent, indent)
    }
  }

  if (minIndent === Infinity) return newCode

  const normalized = lines.map(line => {
    if (!line.trim()) return ''
    const currentIndent = getIndentation(line).length
    const relativeIndent = currentIndent - minIndent
    return baseIndent + ' '.repeat(relativeIndent) + line.trimStart()
  })

  return normalized.join('\n')
}

export interface PatchRequest {
  filename: string
  functionName?: string
  functionStartLine?: number
  functionEndLine?: number
  lineStart?: number
  lineEnd?: number
  newCode: string
  language: string
  dryRun?: boolean
}

export interface PatchResult {
  success: boolean
  error?: string
  originalContent?: string
  modifiedContent?: string
  commitSha?: string
  appliedStartLine?: number
  appliedEndLine?: number
  // Aliases for compatibility with existing code
  originalCode?: string
  patchedCode?: string
  // In-process syntax verification metadata
  astValid?: boolean
  validationConfidence?: 'strong' | 'partial' | 'failed'
}

/**
 * Apply a patch using GitHub Contents API
 */
export const applyPatchAPI = async (
  apiCheckout: ApiCheckout,
  request: PatchRequest
): Promise<PatchResult> => {
  try {
    console.log(`[PATCH] Applying to ${request.filename}`)

    // Get current file content
    const currentFile = await apiCheckout.getFile(request.filename)
    const originalLines = currentFile.content.split('\n')

    // Apply the patch
    let modifiedContent: string

    if (hasSearchReplaceBlocks(request.newCode)) {
      // Preferred path: targeted SEARCH/REPLACE edit blocks (preserves surrounding code & indentation)
      const blocks = parseSearchReplaceBlocks(request.newCode)
      const srResult = applySearchReplaceBlocks(currentFile.content, blocks)
      if (!srResult.success) {
        return {
          success: false,
          error: `SEARCH/REPLACE failed: ${srResult.failed.map(f => f.reason).join('; ')}`
        }
      }
      console.log(
        `[PATCH] Applied ${srResult.applied} SEARCH/REPLACE block(s) via [${srResult.strategyUsed.join(', ')}]`
      )
      modifiedContent = srResult.content
    } else if (request.functionStartLine && request.functionEndLine) {
      // Function-level replacement
      const startIdx = Math.max(0, request.functionStartLine - 1)
      const endIdx = Math.min(originalLines.length, request.functionEndLine)

      const referenceLine = originalLines[startIdx]
      const normalizedCode = normalizeIndentation(request.newCode, referenceLine)

      const before = originalLines.slice(0, startIdx)
      const after = originalLines.slice(endIdx)

      modifiedContent = [
        ...before,
        ...normalizedCode.split('\n'),
        ...after
      ].join('\n')
    } else if (request.lineStart && request.lineEnd) {
      // Line-level replacement
      const startIdx = Math.max(0, request.lineStart - 1)
      const endIdx = Math.min(originalLines.length, request.lineEnd)

      // SAFETY GUARD: Detect when LLM returns full file instead of just the fix
      const originalRangeLen = endIdx - startIdx
      const newCodeLines = request.newCode.split('\n')
      let patchedNewCode = request.newCode
      if (originalRangeLen > 0 && newCodeLines.length > originalRangeLen * 3) {
        console.warn(
          `[PATCH] LLM response (${newCodeLines.length} lines) is ${Math.round(newCodeLines.length / originalRangeLen)}x larger than target range (${originalRangeLen} lines). Attempting to extract only changed lines...`
        )
        const originalRange = originalLines.slice(startIdx, endIdx)
        const extracted = extractChangedLines(originalRange, newCodeLines)
        if (extracted && extracted.length > 0 && extracted.length <= originalRangeLen * 2) {
          console.log(`[PATCH] Extracted ${extracted.length} changed lines from LLM response`)
          patchedNewCode = extracted.join('\n')
        } else {
          console.warn(`[PATCH] Could not extract changed lines. Proceeding with full LLM response (risks duplication).`)
        }
      }

      const referenceLine = originalLines[startIdx]
      const normalizedCode = normalizeIndentation(patchedNewCode, referenceLine)

      const before = originalLines.slice(0, startIdx)
      const after = originalLines.slice(endIdx)

      modifiedContent = [
        ...before,
        ...normalizedCode.split('\n'),
        ...after
      ].join('\n')
    } else {
      throw new Error(
        'Invalid patch request: must specify either function or line range'
      )
    }

    // PYTHON INDENTATION VALIDATION: Prevent LLM from breaking Python indentation
    if (request.language === 'python') {
      const indentationErrors = validatePythonIndentation(modifiedContent)
      if (indentationErrors.length > 0) {
        console.warn(
          `[PATCH] ⚠️ Python indentation errors detected (${indentationErrors.length}):`
        )
        for (const err of indentationErrors.slice(0, 5)) {
          console.warn(`  - line ${err.line}: ${err.message}`)
        }
        // Don't reject the patch - just warn. The git commit + PR review will catch real issues.
      }
    }

    // Lightweight duplicate top-level symbol guard (catches accidental duplicate function insertions
    // across TS/JS/Python/Go/Rust without spinning up a full ts-morph Project on every patch).
    const dupes = findNewDuplicateSymbols(
      currentFile.content,
      modifiedContent,
      request.language
    )
    if (dupes.length > 0) {
      return {
        success: false,
        error: `Patch rejected: introduced duplicate symbol definition(s): ${dupes.join(', ')}`
      }
    }

    const syntaxCheck = validatePatchedSyntax(
      modifiedContent,
      request.language,
      request.filename
    )
    if (syntaxCheck.confidence === 'failed') {
      return {
        success: false,
        error: `Patch rejected: syntax error detected (${syntaxCheck.reason || 'invalid syntax'})`
      }
    }

    // Commit the change via API (unless dryRun)
    let commitSha: string | undefined = undefined
    if (!request.dryRun) {
      const commitMessage = `Fix: ${request.functionName || 'code issue'} in ${request.filename}`
      commitSha = await apiCheckout.updateFile(
        request.filename,
        modifiedContent,
        commitMessage
      )
      console.log(`[PATCH] ✓ Successfully applied patch to ${request.filename}`)
    } else {
      console.log(
        `[PATCH] ✓ Dry run complete for ${request.filename} (skipped commit)`
      )
    }

    return {
      success: true,
      originalContent: currentFile.content,
      modifiedContent,
      commitSha,
      appliedStartLine: request.functionStartLine || request.lineStart,
      appliedEndLine: request.functionEndLine || request.lineEnd,
      // Set aliases for compatibility
      originalCode: currentFile.content,
      patchedCode: modifiedContent,
      astValid: syntaxCheck.astValid,
      validationConfidence: syntaxCheck.confidence
    }
  } catch (error) {
    return {
      success: false,
      error: `Patch application failed: ${error}`
    }
  }
}

/**
 * Rollback a patch using GitHub Contents API
 */
export async function rollbackPatchAPI(
  apiCheckout: ApiCheckout,
  filename: string,
  originalContent: string,
  commitSha: string
): Promise<PatchResult> {
  try {
    console.log(`[ROLLBACK] Rolling back ${filename}`)

    // Restore original content
    const commitMessage = `Rollback: Restore ${filename} to previous state`
    const newCommitSha = await apiCheckout.updateFile(
      filename,
      originalContent,
      commitMessage
    )

    console.log(`[ROLLBACK] ✓ Successfully rolled back ${filename}`)

    return {
      success: true,
      commitSha: newCommitSha
    }
  } catch (error) {
    return {
      success: false,
      error: `Rollback failed: ${error}`
    }
  }
}

/**
 * Extract changed lines from LLM response when it returns full file content instead of just the fix.
 * Works by finding the first differing line between the original range and the LLM response.
 */
function extractChangedLines(originalRange: string[], llmOutput: string[]): string[] | null {
  if (originalRange.length === 0 || llmOutput.length === 0) {
    return null
  }

  // Trim common prefix
  let prefix = 0
  while (
    prefix < originalRange.length &&
    prefix < llmOutput.length &&
    originalRange[prefix].trim() === llmOutput[prefix].trim()
  ) {
    prefix++
  }

  if (prefix === originalRange.length && prefix === llmOutput.length) {
    // No diff found - LLM returned identical content
    return null
  }

  // Trim common suffix (handles insertions/deletions without losing sync!)
  let origEnd = originalRange.length - 1
  let outEnd = llmOutput.length - 1
  while (
    origEnd >= prefix &&
    outEnd >= prefix &&
    originalRange[origEnd].trim() === llmOutput[outEnd].trim()
  ) {
    origEnd--
    outEnd--
  }

  const changedLines = llmOutput.slice(prefix, outEnd + 1)
  if (changedLines.length === 0 || changedLines.length > originalRange.length * 3) {
    return null
  }

  return changedLines
}

interface IndentationError {
  line: number
  message: string
}

/**
 * Validate Python indentation to catch LLM-generated indentation bugs.
 * Checks that:
 * 1. Lines inside blocks (after `:`) have deeper indentation than the block starter
 * 2. No code lines at column 0 unexpectedly (e.g., inside a function body)
 * 3. Indentation doesn't jump by unreasonable amounts
 */
function validatePythonIndentation(code: string): IndentationError[] {
  const errors: IndentationError[] = []
  const lines = code.split('\n')
  let inDedentedBlock = false
  let blockIndent = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    // Skip empty lines, comments, and strings
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      continue
    }

    const indent = line.length - line.trimStart().length

    // Detect block starters (lines ending with ':')
    if (trimmed.endsWith(':') && !trimmed.startsWith('#')) {
      blockIndent = indent
      inDedentedBlock = true
      continue
    }

    // If we're inside a block, the next non-empty line should be indented more
    if (inDedentedBlock && trimmed) {
      if (indent <= blockIndent && !trimmed.startsWith('#') && !trimmed.startsWith('"""') && !trimmed.startsWith("'''")) {
        errors.push({
          line: i + 1,
          message: `Expected indented block body after line ending with ':', found indentation ${indent} (expected > ${blockIndent})`
        })
      }
      inDedentedBlock = false
    }

    // Check for unreasonable indentation jumps (more than 8 spaces per level)
    if (indent > 0 && indent % 4 !== 0 && indent % 2 !== 0) {
      // Odd indentation - possible tab/space mix
      errors.push({
        line: i + 1,
        message: `Suspicious indentation: ${indent} spaces (not a multiple of 2 or 4)`
      })
    }
  }

  return errors
}

/**
 * Count top-level function definitions and return any names whose count increased to > 1
 * after patching (prevents shipping duplicate function declarations/compile errors).
 */
export function findNewDuplicateSymbols(
  original: string,
  modified: string,
  language: string
): string[] {
  const patternFor = (lang: string): RegExp | null => {
    switch (lang) {
      case 'typescript':
      case 'javascript':
        return /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]/gm
      case 'python':
        return /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm
      case 'go':
        return /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/gm
      case 'rust':
        return /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*fn\s+([A-Za-z_]\w*)\s*[<(]/gm
      default:
        return null
    }
  }
  const re = patternFor(language)
  if (!re) return []

  const countDefs = (src: string): Map<string, number> => {
    const counts = new Map<string, number>()
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(src)) !== null) {
      const name = m[1]
      counts.set(name, (counts.get(name) || 0) + 1)
    }
    return counts
  }

  const before = countDefs(original)
  const after = countDefs(modified)
  const introduced: string[] = []
  for (const [name, cnt] of after.entries()) {
    if (cnt > 1 && cnt > (before.get(name) || 0)) {
      introduced.push(name)
    }
  }
  return introduced
}

export interface SyntaxValidationResult {
  astValid: boolean
  confidence: 'strong' | 'partial' | 'failed'
  reason?: string
}

function hasBalancedDelimiters(code: string, language: string): boolean {
  const stack: string[] = []
  const isPy = language === 'python'
  const isRust = language === 'rust'
  const isGo = language === 'go'
  const pairs: Record<string, string> = {')': '(', ']': '[', '}': '{'}
  let inLineComment = false
  let blockDepth = 0
  let quote: string | null = null

  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    const next = code[i + 1]

    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (blockDepth > 0) {
      if (isRust && ch === '/' && next === '*') {
        blockDepth++
        i++
      } else if (ch === '*' && next === '/') {
        blockDepth--
        i++
      }
      continue
    }
    if (quote) {
      if (ch === '\\' && !(isGo && quote === '`')) {
        i++
        continue
      }
      if (quote.length === 3 && code.slice(i, i + 3) === quote) {
        quote = null
        i += 2
      } else if (quote.length === 1 && ch === quote) {
        quote = null
      }
      continue
    }

    if (isPy && ch === '#') {
      inLineComment = true
      continue
    }
    if (!isPy && ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (!isPy && ch === '/' && next === '*') {
      blockDepth = 1
      i++
      continue
    }
    if (isPy && (code.slice(i, i + 3) === '"""' || code.slice(i, i + 3) === "'''")) {
      quote = code.slice(i, i + 3)
      i += 2
      continue
    }
    if (ch === "'" && isRust) {
      // Skip Rust lifetimes like 'a / 'static (no closing quote at +2)
      const after = code[i + 1] || ''
      const after2 = code[i + 2] || ''
      if (/[a-zA-Z_]/.test(after) && after2 !== "'") continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push(ch)
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0 || stack[stack.length - 1] !== pairs[ch]) {
        return false
      }
      stack.pop()
    }
  }
  return stack.length === 0
}

/**
 * Fast, in-process syntax validation without spawning external compilers or
 * running full type-checking (avoids false positives on missing node_modules).
 */
export function validatePatchedSyntax(
  code: string,
  language: string,
  filename = 'file.ts'
): SyntaxValidationResult {
  if (language === 'json') {
    try {
      JSON.parse(code)
      return {astValid: true, confidence: 'strong'}
    } catch (e: any) {
      return {astValid: false, confidence: 'failed', reason: String(e?.message || 'Invalid JSON')}
    }
  }

  if (language === 'typescript' || language === 'javascript') {
    try {
      // Lazy require so pruned production builds without devDependencies still work
      const ts = require('typescript') as typeof import('typescript')
      const lower = filename.toLowerCase()
      const scriptKind = lower.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : lower.endsWith('.jsx')
          ? ts.ScriptKind.JSX
          : lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')
            ? ts.ScriptKind.JS
            : ts.ScriptKind.TS
      const sf = ts.createSourceFile(
        filename,
        code,
        ts.ScriptTarget.Latest,
        false,
        scriptKind
      ) as any
      const diags: any[] = sf.parseDiagnostics || []
      if (diags.length === 0) {
        return {astValid: true, confidence: 'strong'}
      }
      const first =
        typeof diags[0]?.messageText === 'string'
          ? diags[0].messageText
          : diags[0]?.messageText?.messageText || 'Syntax error'
      return {
        astValid: false,
        confidence: 'failed',
        reason: `${diags.length} syntax error(s): ${first}`
      }
    } catch {
      const balanced = hasBalancedDelimiters(code, language)
      return balanced
        ? {astValid: true, confidence: 'partial'}
        : {astValid: false, confidence: 'failed', reason: 'Unbalanced delimiters'}
    }
  }

  if (language === 'python') {
    const indentErrs = validatePythonIndentation(code)
    const balanced = hasBalancedDelimiters(code, language)
    if (!balanced) {
      return {astValid: false, confidence: 'failed', reason: 'Unbalanced delimiters'}
    }
    return {
      astValid: indentErrs.length === 0,
      confidence: 'partial',
      ...(indentErrs.length > 0 ? {reason: indentErrs[0].message} : {})
    }
  }

  if (
    ['go', 'rust', 'java', 'kotlin', 'csharp', 'cpp', 'c', 'php', 'swift', 'solidity', 'zig', 'dart'].includes(
      language
    )
  ) {
    const balanced = hasBalancedDelimiters(code, language)
    return balanced
      ? {astValid: true, confidence: 'partial'}
      : {astValid: false, confidence: 'failed', reason: 'Unbalanced delimiters'}
  }

  return {astValid: true, confidence: 'partial'}
}
