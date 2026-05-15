/**
 * Autofix Orchestrator
 *
 * Main entry point for AI-driven code fixing.
 * Replaces heuristic patches with LLM-generated targeted fixes.
 *
 * Architecture:
 *   Review Issue → Extract Context → Build Prompt → LLM Generates Patch → Safe Apply → Verify
 */

import {extractIssueContextAPI, IssueLocation} from './api-context-extractor'
import {ApiCheckout} from '../api-checkout'
import {
  buildAutofixPrompt,
  isAutofixable,
  IssueDetails,
  AUTOFIXABLE_CATEGORIES
} from './prompt-builder'
import {applyPatchAPI, PatchResult, PatchRequest} from './api-patch-applicator'

// Import probotContext for context passing
import {getCurrentContext} from '../context'

// Re-export types
export {ExtractedContext} from './api-context-extractor'
export {IssueDetails, AutofixPrompt, isAutofixable} from './prompt-builder'
export {PatchResult, PatchRequest} from './api-patch-applicator'

export interface AutofixOptions {
  apiCheckout: ApiCheckout
  // Maximum context size to send to LLM (approximate tokens)
  maxContextTokens?: number
  // Whether to create draft PRs for non-fully-verified fixes
  draftForPartial?: boolean
  // Categories to autofix (subset of AUTOFIXABLE_CATEGORIES)
  enabledCategories?: string[]
  // Severity threshold (don't autofix critical without review)
  maxSeverity?: 'minor' | 'major'
  // Whether to perform a dry run (no changes applied)
  dryRun?: boolean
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
  llmClient: any, // Your Bot class or similar
  probotContext?: any // Optional probotContext for API checkout
): Promise<AutofixResult> {
  console.log(`[AUTOFIX] Processing issue: ${issue.title} (${issue.category})`)

  // Step 1: Check if issue is autofixable (Filters REMOVED by user request)
  // All issues are now forcefully applied
  if (false) {
    console.log(
      `[AUTOFIX] Issue skipped: category=${issue.category}, severity=${issue.severity}`
    )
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
  console.log(
    `[AUTOFIX] Extracting context for ${location.filename}:${location.startLine}`
  )
  const context = await extractIssueContextAPI(options.apiCheckout, location)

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
    language: context.language,
    dryRun: options.dryRun
  }

  const patchResult = await applyPatchAPI(options.apiCheckout, patchRequest)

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
    const result = await processIssueForAutofix(
      issue,
      location,
      options,
      llmClient
    )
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
  endLine: number,
  remedyOverride?: string
): string | null {
  // If we have an explicit remedy from the LLM, use it!
  // This is much safer than trying to extract it from the patched file.
  if (remedyOverride) {
    return remedyOverride
  }

  // Fallback: robust extraction
  // If line counts are same, extract the changed region
  if (originalLines.length === newLines.length) {
    const changedLines: string[] = []
    let foundChange = false

    // We only care about the region around the suspected change
    const startIdx = Math.max(0, startLine - 5)
    const endIdx = Math.min(newLines.length, endLine + 5)

    for (let i = startIdx; i < endIdx; i++) {
      if (originalLines[i] !== newLines[i]) {
        changedLines.push(newLines[i])
        foundChange = true
      }
    }

    if (foundChange) {
      return changedLines.join('\n')
    }
  }

  // If different lengths or no specific change found, return the slice of the new code
  // representing the requested range.
  return newLines.slice(startLine - 1, endLine).join('\n') || null
}

/**
 * Clean LLM response to extract just the code
 */
function cleanLLMResponse(response: string): string | null {
  if (!response || !response.trim()) return null

  let cleaned = response.trim()

  // Remove <think> blocks from reasoning models
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>\n*/gi, '').trim()

  // Try to match complete code block
  const codeBlockMatch = cleaned.match(/```(?:\w+)?\n?([\s\S]*?)```/)
  if (codeBlockMatch) {
    cleaned = codeBlockMatch[1].trim()
  } else {
    // Check if it's an unclosed code block (truncated)
    const unclosedMatch = cleaned.match(/```(?:\w+)?\n?([\s\S]*)$/)
    if (unclosedMatch) {
      // If it's truncated, it's missing closing braces and is extremely dangerous.
      // We must reject it outright rather than trying to apply half a function.
      return null
    }
  }

  // Remove common prefixes LLMs add
  const prefixesToRemove = [
    /^Here is the fixed code:?\s*/i,
    /^Fixed code:?\s*/i,
    /^Updated function:?\s*/i,
    /^Here\'s the solution:?\s*/i,
    /^The fixed code is:?\s*/i,
    /^Code:?\s*/i
  ]

  for (const prefix of prefixesToRemove) {
    if (prefix.test(cleaned)) {
      const newCleaned = cleaned.replace(prefix, '').trim()
      // Safety check: if the prefix removal resulted in a very short or empty string,
      // it might have matched a false positive. Only apply if the result looks like code.
      if (newCleaned.length > 5) {
        cleaned = newCleaned
      }
    }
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
export function classifyIssue(
  title: string,
  description: string
): IssueDetails['category'] {
  const text = `${title} ${description}`.toLowerCase()

  // Performance patterns
  if (
    /\b(n²|quadratic|o\(n\^2\)|inefficient|slow|performance|memory leak|cache|optimize|complexity)\b/.test(
      text
    )
  ) {
    return 'performance'
  }

  // Security patterns
  if (
    /\b(sql injection|xss|unsafe eval|injection|escape|sanitize|auth|permission|csrf|cve)\b/.test(
      text
    )
  ) {
    return 'security'
  }

  // Reliability/Null safety patterns
  if (
    /\b(null|undefined|check|handle|error|exception|crash|promise|async|await|race condition|deadlock)\b/.test(
      text
    )
  ) {
    return 'reliability'
  }

  // Maintainability (usually not autofixable)
  if (
    /\b(refactor|complex|clean code|maintain|readable|naming|structure)\b/.test(
      text
    )
  ) {
    return 'maintainability'
  }

  // Syntax patterns
  if (
    /\b(syntax|semicolon|type error|missing|typo|undefined variable|unclosed|unmatched)\b/.test(
      text
    )
  ) {
    return 'syntax'
  }

  // Logic patterns (bugs that produce wrong results without crashing)
  if (
    /\b(logic|incorrect|wrong|inverted|off.by.one|flipped|swapped|reversed|should be|broken|filter|variance|denominator|clamp|check.*missing|no longer|forgot)\b/.test(
      text
    )
  ) {
    return 'logic'
  }

  // API/interface change patterns
  if (
    /\b(api|interface|contract|format changed|default.*changed|signature|parameter|return.*type|breaking)\b/.test(
      text
    )
  ) {
    return 'api'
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

/**
 * Group issues by their containing function
 * This prevents patching conflicts when multiple issues affect the same function
 */
interface FunctionIssueGroup {
  functionName: string
  filename: string
  functionStartLine: number
  functionEndLine: number
  functionCode: string
  issues: Array<{issue: IssueDetails; location: IssueLocation}>
}

export async function groupIssuesByFunction(
  issues: Array<{issue: IssueDetails; location: IssueLocation}>,
  options: AutofixOptions
): Promise<FunctionIssueGroup[]> {
  const groups: Map<string, FunctionIssueGroup> = new Map()

  for (const item of issues) {
    const {issue, location} = item

    // Extract context to find containing function
    const context = await extractIssueContextAPI(options.apiCheckout, location)

    if (!context?.containingFunction) {
      // No function found - treat as individual issue
      const key = `${location.filename}:${location.startLine}`
      groups.set(key, {
        functionName: 'unknown',
        filename: location.filename,
        functionStartLine: location.startLine,
        functionEndLine: location.endLine,
        functionCode: context?.targetLines || '',
        issues: [item]
      })
      continue
    }

    const func = context.containingFunction
    const key = `${location.filename}:${func.startLine}-${func.endLine}`

    if (!groups.has(key)) {
      groups.set(key, {
        functionName: func.name,
        filename: location.filename,
        functionStartLine: func.startLine,
        functionEndLine: func.endLine,
        functionCode: func.code,
        issues: []
      })
    }

    groups.get(key)!.issues.push(item)
  }

  return Array.from(groups.values())
}

/**
 * Build a prompt for multiple issues in the same function
 */
function buildMultiIssuePrompt(
  functionCode: string,
  functionName: string,
  filename: string,
  language: string,
  issues: IssueDetails[]
): string {
  const parts: string[] = []

  parts.push(`You are a precise code fix generator.`)
  parts.push(``)
  parts.push(`TASK: Fix MULTIPLE issues in the provided function.`)
  parts.push(``)
  parts.push(`RULES:`)
  parts.push(
    `1. Return ONLY the fixed code - no explanations, no markdown blocks`
  )
  parts.push(`2. Fix ALL listed issues in a single pass`)
  parts.push(
    `3. Preserve all existing behavior unless the issue requires changing it`
  )
  parts.push(`4. Keep the same function signature and return type`)
  parts.push(`5. Do not add comments explaining the fixes`)
  parts.push(`6. Ensure all fixes work together without conflicts`)
  parts.push(``)
  parts.push(`OUTPUT FORMAT:`)
  parts.push(
    `Return ONLY the complete, fixed function ready to be copy-pasted.`
  )
  parts.push(``)
  parts.push(`CURRENT FUNCTION: ${functionName}`)
  parts.push(`File: ${filename}`)
  parts.push(``)
  parts.push(`FUNCTION CODE:`)
  parts.push('```' + language)
  parts.push(functionCode)
  parts.push('```')
  parts.push(``)

  // List all issues
  parts.push(`ISSUES TO FIX (${issues.length}):`)
  issues.forEach((issue, idx) => {
    parts.push(``)
    parts.push(`${idx + 1}. [${issue.category.toUpperCase()}] ${issue.title}`)
    parts.push(`   Severity: ${issue.severity}`)
    parts.push(`   Location: lines ${issue.lineStart}-${issue.lineEnd}`)
    parts.push(`   Description: ${issue.description}`)
  })

  parts.push(``)
  parts.push(`REQUIREMENTS:`)
  parts.push(`- Fix ALL ${issues.length} issues listed above`)
  parts.push(`- Ensure fixes don't conflict with each other`)
  parts.push(`- Preserve all existing behavior not related to the issues`)
  parts.push(`- Return the complete fixed function`)
  parts.push(`- NO explanations, ONLY code`)
  parts.push(``)
  parts.push(`RETURN THE FIXED FUNCTION NOW:`)

  return parts.join('\n')
}

/**
 * Process multiple issues grouped by function
 * WAY more stable than patching issues independently
 */
export async function processGroupedIssues(
  issues: Array<{issue: IssueDetails; location: IssueLocation}>,
  options: AutofixOptions,
  llmClient: any
): Promise<AutofixResult[]> {
  console.log(`[AUTOFIX] Grouping ${issues.length} issues by function...`)

  // Group issues by containing function
  const groups = await groupIssuesByFunction(issues, options)
  console.log(`[AUTOFIX] Grouped into ${groups.length} function groups`)

  const allResults: AutofixResult[] = []

  for (const group of groups) {
    const {
      functionName,
      filename,
      functionStartLine,
      functionEndLine,
      functionCode,
      issues: groupIssues
    } = group

    console.log(
      `[AUTOFIX] Processing group: ${functionName} (${groupIssues.length} issues)`
    )

    // If single issue, use normal flow
    if (groupIssues.length === 1) {
      const result = await processIssueForAutofix(
        groupIssues[0].issue,
        groupIssues[0].location,
        options,
        llmClient
      )
      allResults.push(result)
      continue
    }

    // Multiple issues - process together
    const issueDetails = groupIssues.map(g => g.issue)
    const language = filename.endsWith('.ts') ? 'typescript' : 'javascript'

    // Filters REMOVED by user request
    const fixableIssues = issueDetails.filter(issue => {
      return true // Apply ALL issues unconditionally
    })

    if (fixableIssues.length === 0) {
      console.log(`[AUTOFIX] No fixable issues in group ${functionName}`)
      for (const {issue, location} of groupIssues) {
        allResults.push({
          success: false,
          issue,
          location,
          fixable: false,
          category: issue.category,
          error: 'Not autofixable'
        })
      }
      continue
    }

    // Build multi-issue prompt
    const prompt = buildMultiIssuePrompt(
      functionCode,
      functionName,
      filename,
      language,
      fixableIssues
    )

    console.log(
      `[AUTOFIX] Calling LLM for ${fixableIssues.length} issues in ${functionName}`
    )

    try {
      const [response] = await llmClient.chat(prompt, {})
      const generatedCode = cleanLLMResponse(response)

      if (!generatedCode) {
        throw new Error('LLM returned empty response')
      }

      console.log(
        `[AUTOFIX] LLM generated ${generatedCode.length} chars for multi-fix`
      )

      // Apply patch
      const patchRequest: PatchRequest = {
        filename,
        functionName,
        functionStartLine,
        functionEndLine,
        newCode: generatedCode,
        language,
        dryRun: options.dryRun
      }

      const patchResult = await applyPatchAPI(options.apiCheckout, patchRequest)

      if (!patchResult.success) {
        throw new Error(`Patch failed: ${patchResult.error}`)
      }

      console.log(`[AUTOFIX] ✓ Applied multi-fix to ${functionName}`)

      // Mark all fixable issues as success
      for (const issue of fixableIssues) {
        const location = groupIssues.find(g => g.issue === issue)!.location
        allResults.push({
          success: true,
          issue,
          location,
          fixable: true,
          category: issue.category,
          llmResponse: generatedCode,
          patchResult
        })
      }

      // Mark non-fixable issues as failed
      for (const issue of issueDetails.filter(
        i => !fixableIssues.includes(i)
      )) {
        const location = groupIssues.find(g => g.issue === issue)!.location
        allResults.push({
          success: false,
          issue,
          location,
          fixable: false,
          category: issue.category,
          error: 'Not autofixable'
        })
      }
    } catch (err: any) {
      console.log(`[AUTOFIX] ✗ Multi-fix failed: ${err.message}`)
      // All issues in group fail
      for (const {issue, location} of groupIssues) {
        allResults.push({
          success: false,
          issue,
          location,
          fixable: true,
          category: issue.category,
          error: err.message
        })
      }
    }

    // Delay between groups
    await new Promise(r => setTimeout(r, 500))
  }

  return allResults
}
