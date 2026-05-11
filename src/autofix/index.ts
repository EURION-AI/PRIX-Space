/**
 * Autofix Orchestrator
 * 
 * Main entry point for AI-driven code fixing.
 * Replaces heuristic patches with LLM-generated targeted fixes.
 * 
 * Architecture:
 *   Review Issue → Extract Context → Build Prompt → LLM Generates Patch → Safe Apply → Verify
 */

import {extractIssueContext, formatContextForLLM, IssueLocation} from './context-extractor'
import {buildAutofixPrompt, isAutofixable, IssueDetails, AUTOFIXABLE_CATEGORIES} from './prompt-builder'
import {applyPatch, rollbackPatch, PatchResult, PatchRequest} from './patch-applicator'

// Re-export types
export {ExtractedContext} from './context-extractor'
export {IssueDetails, AutofixPrompt, isAutofixable} from './prompt-builder'
export {PatchResult, PatchRequest} from './patch-applicator'

export interface AutofixOptions {
  workingDir: string
  // Maximum context size to send to LLM (approximate tokens)
  maxContextTokens?: number
  // Whether to create draft PRs for non-fully-verified fixes
  draftForPartial?: boolean
  // Categories to autofix (subset of AUTOFIXABLE_CATEGORIES)
  enabledCategories?: string[]
  // Severity threshold (don't autofix critical without review)
  maxSeverity?: 'minor' | 'major'
}

export interface AutofixResult {
  success: boolean
  issue: IssueDetails
  location: IssueLocation
  patchResult?: PatchResult
  llmPrompt?: string
  llmResponse?: string
  error?: string
  // Metadata for tracking
  fixable: boolean
  category: string
}

/**
 * Main entry point: Process a review issue through the autofix pipeline
 */
export async function processIssueForAutofix(
  issue: IssueDetails,
  location: IssueLocation,
  options: AutofixOptions,
  llmClient: any // Your Bot class or similar
): Promise<AutofixResult> {
  
  console.log(`[AUTOFIX] Processing issue: ${issue.title} (${issue.category})`)

  // Step 1: Check if issue is autofixable
  const enabledCategories = options.enabledCategories || [...AUTOFIXABLE_CATEGORIES]
  const categoryEnabled = enabledCategories.includes(issue.category)
  const severityAllowed = !options.maxSeverity || issue.severity !== 'critical'
  
  if (!isAutofixable(issue) || !categoryEnabled || !severityAllowed) {
    console.log(`[AUTOFIX] Issue skipped: category=${issue.category}, severity=${issue.severity}`)
    return {
      success: false,
      issue,
      location,
      fixable: false,
      category: issue.category,
      error: `Not autofixable: ${issue.category} category or ${issue.severity} severity`
    }
  }

  // Step 2: Extract localized context
  console.log(`[AUTOFIX] Extracting context for ${location.filename}:${location.startLine}`)
  const context = extractIssueContext(options.workingDir, location)
  
  if (!context) {
    return {
      success: false,
      issue,
      location,
      fixable: true,
      category: issue.category,
      error: 'Failed to extract code context'
    }
  }

  // Step 3: Build LLM prompt
  console.log(`[AUTOFIX] Building prompt`)
  const prompt = buildAutofixPrompt(context, issue)

  // Step 4: Call LLM to generate patch
  console.log(`[AUTOFIX] Calling LLM for patch generation`)
  let generatedCode: string | null = null
  
  try {
    // Use your existing Bot class
    const [response] = await llmClient.chat(
      `${prompt.systemPrompt}\n\n${prompt.userPrompt}`,
      {}
    )
    
    generatedCode = cleanLLMResponse(response)
    
    if (!generatedCode) {
      return {
        success: false,
        issue,
        location,
        fixable: true,
        category: issue.category,
        llmPrompt: prompt.userPrompt,
        error: 'LLM returned empty response'
      }
    }

    console.log(`[AUTOFIX] LLM generated ${generatedCode.length} chars of code`)

  } catch (err: any) {
    return {
      success: false,
      issue,
      location,
      fixable: true,
      category: issue.category,
      llmPrompt: prompt.userPrompt,
      error: `LLM call failed: ${err.message}`
    }
  }

  // Step 5: Apply patch safely
  console.log(`[AUTOFIX] Applying patch`)
  const patchRequest: PatchRequest = {
    filename: location.filename,
    functionName: context.containingFunction?.name,
    functionStartLine: context.containingFunction?.startLine,
    functionEndLine: context.containingFunction?.endLine,
    // Fallback to line range if function not identified
    lineStart: context.containingFunction ? undefined : location.startLine,
    lineEnd: context.containingFunction ? undefined : location.endLine,
    newCode: generatedCode,
    language: context.language
  }

  const patchResult = applyPatch(options.workingDir, patchRequest)

  if (!patchResult.success) {
    console.log(`[AUTOFIX] Patch failed: ${patchResult.error}`)
    return {
      success: false,
      issue,
      location,
      fixable: true,
      category: issue.category,
      llmPrompt: prompt.userPrompt,
      llmResponse: generatedCode,
      patchResult,
      error: `Patch application failed: ${patchResult.error}`
    }
  }

  console.log(`[AUTOFIX] Successfully applied patch to ${location.filename}`)

  return {
    success: true,
    issue,
    location,
    fixable: true,
    category: issue.category,
    llmPrompt: prompt.userPrompt,
    llmResponse: generatedCode,
    patchResult
  }
}

/**
 * Process multiple issues in batch
 * Returns results for all issues, including non-fixable ones
 */
export async function batchProcessIssues(
  issues: Array<{issue: IssueDetails; location: IssueLocation}>,
  options: AutofixOptions,
  llmClient: any
): Promise<AutofixResult[]> {
  
  const results: AutofixResult[] = []
  
  for (const {issue, location} of issues) {
    const result = await processIssueForAutofix(issue, location, options, llmClient)
    results.push(result)
    
    // Small delay to avoid rate limits
    await new Promise(r => setTimeout(r, 500))
  }
  
  return results
}

/**
 * Extract the changed content between original and patched code
 * Used to create a remedy/suggestion representation
 */
export function extractChangedContent(
  originalLines: string[],
  newLines: string[],
  startLine: number,
  endLine: number
): string | null {
  // Simple approach: find the diff and extract changed lines
  // In a real implementation, this would use a proper diff algorithm
  
  // If line counts are same, extract the changed region
  if (originalLines.length === newLines.length) {
    const changedLines: string[] = []
    let foundChange = false
    
    for (let i = 0; i < originalLines.length; i++) {
      if (originalLines[i] !== newLines[i]) {
        changedLines.push(newLines[i])
        foundChange = true
      }
    }
    
    if (foundChange) {
      return changedLines.join('\n')
    }
  }
  
  // If different lengths, return the whole function or region
  // This is a simplified version - real implementation would be smarter
  return newLines.slice(startLine - 1, endLine).join('\n') || null
}

/**
 * Clean LLM response to extract just the code
 */
function cleanLLMResponse(response: string): string | null {
  if (!response || !response.trim()) return null

  let cleaned = response.trim()

  // Remove markdown code blocks if present
  const codeBlockMatch = cleaned.match(/```(?:\w+)?\n?([\s\S]*?)```/)
  if (codeBlockMatch) {
    cleaned = codeBlockMatch[1].trim()
  }

  // Remove common prefixes LLMs add
  const prefixesToRemove = [
    /^Here is the fixed code:?/i,
    /^Fixed code:?/i,
    /^Updated function:?/i,
    /^Here\'s the solution:?/i,
    /^The fixed code is:?/i,
    /^Code:?/i
  ]

  for (const prefix of prefixesToRemove) {
    cleaned = cleaned.replace(prefix, '').trim()
  }

  // Remove trailing explanations
  const explanationPatterns = [
    /\n\nThis fix/,
    /\n\nExplanation/,
    /\n\nNote:/,
    /\n\nI\'ve/,
    /\n\nThe changes/,
    /\n\nThis change/,
    /\n\nHope this helps/,
    /\n\nLet me know/
  ]

  for (const pattern of explanationPatterns) {
    const match = cleaned.match(pattern)
    if (match) {
      cleaned = cleaned.substring(0, match.index).trim()
    }
  }

  return cleaned || null
}

/**
 * Classification helper: Determine issue category from title/description
 */
export function classifyIssue(title: string, description: string): IssueDetails['category'] {
  const text = `${title} ${description}`.toLowerCase()
  
  // Performance patterns
  if (/\b(n²|quadratic|o\(n\^2\)|inefficient|slow|performance|memory leak|cache|optimize|complexity)\b/.test(text)) {
    return 'performance'
  }
  
  // Security patterns
  if (/\b(sql injection|xss|unsafe eval|injection|escape|sanitize|auth|permission|csrf|cve)\b/.test(text)) {
    return 'security'
  }
  
  // Reliability/Null safety patterns
  if (/\b(null|undefined|check|handle|error|exception|crash|promise|async|await|race condition|deadlock)\b/.test(text)) {
    return 'reliability'
  }
  
  // Maintainability (usually not autofixable)
  if (/\b(refactor|complex|clean code|maintain|readable|naming|structure)\b/.test(text)) {
    return 'maintainability'
  }
  
  // Syntax patterns
  if (/\b(syntax|semicolon|type error|missing|typo|undefined variable)\b/.test(text)) {
    return 'syntax'
  }
  
  return 'maintainability' // Default to review-only
}

/**
 * Generate issue details from review comment
 */
export function parseReviewToIssue(
  title: string,
  description: string,
  severity: 'critical' | 'major' | 'minor' | 'info',
  filename: string,
  lineStart: number,
  lineEnd: number
): IssueDetails {
  return {
    title,
    description,
    severity,
    category: classifyIssue(title, description),
    lineStart,
    lineEnd
  }
}
