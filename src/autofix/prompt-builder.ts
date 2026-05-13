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
  const systemPrompt = `You are a precise code fix generator.

TASK: Fix the specific issue in the provided code.

RULES:
1. PRESERVE INDENTATION: Include ALL leading whitespace. The code must be a drop-in replacement with exact same indentation as original.
2. Return ONLY the fixed code - no explanations, no markdown blocks, no "Here's the fix"
3. Preserve all existing behavior unless the issue requires changing it
4. Keep the same function/class structure and exports
5. Maintain the same types and signatures exactly as they are
6. Do not add comments explaining the fix unless the original had comments
7. Match the original code style (indentation, naming, etc)

OUTPUT FORMAT:
Return ONLY the complete, fixed function/class/code block ready to be copy-pasted into the file.

CRITICAL RULES:
1. INDENTATION IS MANDATORY: Every returned code line MUST start with the correct indentation (leading spaces). Do NOT strip indentation.
2. MATCH FORMAT EXACTLY: If the code provided is an anonymous arrow function \`(args) => { ... }\`, return an anonymous arrow function. DO NOT add a name or change it to \`function name() { ... }\`.
3. NO MARKDOWN: Do not use \`\`\` code fence blocks. Return raw text only.
4. NO EXPLANATIONS: Do not include any text like "Here is the fix" or "The issue was...".
5. COMPLETE CODE: Return the entire block, including all closing braces. Do not truncate.
6. NO IMPORTS: Do not add new \`import\` statements into the function block.

DO NOT:
- Add markdown code blocks (\`\`\`)
- Explain what you changed
- Include issue description in output
- Return partial snippets that break compilation
- Rename anonymous functions
- Return any imports, surrounding context, or unrelated code — ONLY the specific lines being fixed`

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
function buildUserPrompt(
  context: ExtractedContext,
  issue: IssueDetails
): string {
  const parts: string[] = []

  // Issue header
  parts.push(`Issue Type: ${issue.category.toUpperCase()}`)
  parts.push(`Severity: ${issue.severity.toUpperCase()}`)
  parts.push(`File: ${context.filename}`)
  if (context.containingFunction) {
    parts.push(`Function: ${context.containingFunction.name}`)
  }
  parts.push('')

  // Issue description
  parts.push(`ISSUE:`)
  parts.push(issue.title)
  parts.push('')
  parts.push(issue.description)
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
    parts.push(`- Return ONLY the replacement for the target lines, NOT the entire file`)
    parts.push(`- Do NOT include imports, surrounding context, or any code outside the target range`)
  }
  if (context.language === 'python') {
    parts.push(`- PRESERVE EXACT INDENTATION: Match the original indentation level exactly. Do not add or remove leading spaces. Python uses whitespace as syntax - wrong indentation WILL break the code.`)
  }
  parts.push(`- NO explanations, ONLY code`)
  parts.push('')

  // Final instruction
  parts.push(`RETURN THE FIXED CODE NOW:`)

  return parts.join('\n')
}

/**
 * Example prompts for different issue types
 */
export const EXAMPLE_PROMPTS = {
  performance: `Issue Type: PERFORMANCE
Severity: MAJOR
File: lib/utils/search.ts
Function: inefficientSearch

ISSUE:
Quadratic search algorithm

The function uses an O(n²) nested loop search unnecessarily.

CURRENT FUNCTION CODE (lines 1-9):
\`\`\`
function inefficientSearch(data, target) {
  for (let i = 0; i < data.length; i++) {
    for (let j = 0; j < data.length; j++) {
      if (data[j] === target) {
        return data[j]
      }
    }
  }
}
\`\`\`

NOTE: The issue is located at lines 2-7 within the function above.

REQUIREMENTS:
- Fix the performance issue: Quadratic search algorithm
- Optimize to O(n) complexity
- Preserve all existing behavior
- Do not remove any functionality
- Keep the same types and function signature
- Return the complete fixed function
- NO explanations, ONLY code

RETURN THE FIXED CODE NOW:`,

  security: `Issue Type: SECURITY
Severity: MAJOR
File: api/handlers.ts
Function: processUserInput

ISSUE:
Unsafe eval execution

Code uses eval() on user input which enables arbitrary code execution.

CURRENT FUNCTION CODE (lines 1-4):
\`\`\`
function processUserInput(input) {
  const result = eval(input);
  return result;
}
\`\`\`

NOTE: The issue is located at line 2 within the function above.

REQUIREMENTS:
- Fix the security issue: Unsafe eval execution
- Use JSON.parse for JSON data, or structured parsing
- Preserve the function signature and return type
- Do not remove any functionality
- Keep the same types and function signature
- Return the complete fixed function
- NO explanations, ONLY code

RETURN THE FIXED CODE NOW:`,

  nullsafety: `Issue Type: RELIABILITY
Severity: MAJOR
File: utils/merge.ts
Function: deepMerge

ISSUE:
Potential null reference

Object property access without null check can crash on null/undefined.

CURRENT FUNCTION CODE (lines 1-9):
\`\`\`
function deepMerge(target, source) {
  for (const key in source) {
    if (typeof source[key] === 'object') {
      target[key] = deepMerge(target[key], source[key]);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}
\`\`\`

NOTE: The issue is located at lines 2-7 within the function above.

REQUIREMENTS:
- Fix the reliability issue: Potential null reference
- Add proper null/undefined checks
- Handle edge cases (null target, null source)
- Preserve all existing behavior for valid inputs
- Do not remove any functionality
- Keep the same types and function signature
- Return the complete fixed function
- NO explanations, ONLY code

RETURN THE FIXED CODE NOW:`
}
