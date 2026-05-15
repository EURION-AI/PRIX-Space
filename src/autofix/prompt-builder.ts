/**
 * Prompt Builder for AI Autofix
 *
 * Constructs focused, deterministic prompts for code generation.
 * Goal: Get raw code patches, not explanations.
 */

import {ExtractedContext} from './context-extractor'

export interface IssueDetails {
  title: string
  description: string
  severity: 'critical' | 'major' | 'minor' | 'info'
  category:
    | 'performance'
    | 'security'
    | 'reliability'
    | 'maintainability'
    | 'syntax'
    | 'logic'
    | 'api'
  lineStart: number
  lineEnd: number
}

export interface AutofixPrompt {
  systemPrompt: string
  userPrompt: string
  expectedFormat: 'code_only' | 'diff' | 'function_replacement'
}

/**
 * Issues that are deterministically autofixable vs require human judgment
 */
export const AUTOFIXABLE_CATEGORIES = [
  'performance', // O(n²)→O(n), memory leaks, etc
  'security', // SQL injection, XSS, unsafe eval
  'reliability', // Null checks, error handling, race conditions
  'syntax', // Missing semicolons, type errors
  'logic', // Wrong comparisons, off-by-one, inverted logic
  'api' // Changed defaults, breaking signature changes
] as const

export const REVIEW_ONLY_CATEGORIES = [
  'maintainability', // "consider refactoring", "too complex"
  'architecture', // Design pattern suggestions
  'vague' // Ambiguous suggestions
]

/**
 * Check if an issue should be autofixed or left for human review
 */
export function isAutofixable(issue: IssueDetails): boolean {
  // Return true for everything as per user request to forcefully apply ALL fixes
  return true
}

/**
 * Build a deterministic code-generation prompt
 */
export function buildAutofixPrompt(
  context: ExtractedContext,
  issue: IssueDetails
): AutofixPrompt {
  const systemPrompt = `Fix the issue. Return ONLY fixed code. No explanations, no markdown.

Rules:
- Preserve exact indentation (drop-in replacement)
- Preserve existing behavior, types, and signatures
- Match original code style (indentation, naming)
- Keep same function/class structure and exports
- No new imports inside function block
- Return complete code with all closing braces
- No markdown fences, no explanations, no issue description in output`

  const userPrompt = buildUserPrompt(context, issue)

  return {
    systemPrompt,
    userPrompt,
    expectedFormat: context.containingFunction
      ? 'function_replacement'
      : 'code_only'
  }
}

/**
 * Build the user-facing portion of the prompt
 */
function stripMarkdownNoise(text: string): string {
  return text
    .replace(/\*\*Confidence:.*?\*\*.*/s, '')
    .replace(/\*\*Risk:.*/g, '')
    .replace(/\*\*Validated:.*/g, '')
    .replace(/<details>[\s\S]*?<\/details>/g, '')
    .replace(/---+/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function buildUserPrompt(
  context: ExtractedContext,
  issue: IssueDetails
): string {
  const parts: string[] = []

  parts.push(`Issue Type: ${issue.category.toUpperCase()}`)
  parts.push(`Severity: ${issue.severity.toUpperCase()}`)
  parts.push(`File: ${context.filename}`)
  if (context.containingFunction) {
    parts.push(`Function: ${context.containingFunction.name}`)
  }
  parts.push('')

  parts.push(`ISSUE:`)
  parts.push(issue.title)
  parts.push('')
  parts.push(stripMarkdownNoise(issue.description))
  parts.push('')

  // Code context - ONLY show complete function, no misleading line ranges
  if (context.containingFunction) {
    parts.push(
      `CURRENT FUNCTION CODE (lines ${context.containingFunction.startLine}-${context.containingFunction.endLine}):`
    )
    parts.push('```' + context.language)
    parts.push(context.containingFunction.code)
    parts.push('```')
    parts.push('')

    // Note: Issue is within this function, model should identify the problem from description
    parts.push(
      `NOTE: The issue is located at lines ${issue.lineStart}-${issue.lineEnd} within the function above.`
    )
    parts.push('')
  } else {
    // Fallback: show surrounding context
    parts.push(`CODE CONTEXT:`)
    parts.push('```' + context.language)
    parts.push(context.surroundingContext)
    parts.push('```')
    parts.push('')

    parts.push(`TARGET LINES (${issue.lineStart}-${issue.lineEnd}):`)
    parts.push('```' + context.language)
    parts.push(context.targetLines)
    parts.push('```')
    parts.push('')
  }

  // Requirements
  parts.push(`REQUIREMENTS:`)
  parts.push(`- Fix the ${issue.category} issue: ${issue.title}`)
  parts.push(`- Preserve all existing behavior`)
  parts.push(`- Do not remove any functionality`)
  if (context.containingFunction) {
    parts.push(`- Keep the same types and function signature`)
    parts.push(`- Return the complete fixed function`)
  } else {
    parts.push(
      `- Return ONLY the replacement for the target lines, NOT the entire file`
    )
    parts.push(
      `- Do NOT include imports, surrounding context, or any code outside the target range`
    )
  }
  if (context.language === 'python') {
    parts.push(
      `- PRESERVE EXACT INDENTATION: Match the original indentation level exactly. Do not add or remove leading spaces. Python uses whitespace as syntax - wrong indentation WILL break the code.`
    )
  }
  parts.push(`- NO explanations, ONLY code`)
  parts.push('')

  // Final instruction
  parts.push(`RETURN THE FIXED CODE NOW:`)

  return parts.join('\n')
}

// EXAMPLE_PROMPTS removed — unused
