import {Inputs} from './inputs'

/**
 * SECURITY: Sanitize user-controlled input to prevent prompt injection
 * Removes special tokens, escapes backticks, limits size
 */
export function sanitizeForPrompt(input: string): string {
  if (!input) return ''
  return input
    .replace(/<\|.*?\|>/g, '') // strip special tokens like <|endoftext|>
    .replace(/\$system_message/gi, '') // remove system message markers
    .replace(/```[\s\S]*?```/g, '[code block removed]') // remove code blocks
    .replace(/`/g, "'") // escape backticks with single quotes
    .slice(0, 4000) // limit size to prevent token explosion
}

/**
 * OPTIMIZED PROMPTS: Concise, direct, minimal token usage
 * Removed: verbose formatting, repeated instructions, excessive examples
 * Goal: <400 tokens per prompt, single call per file
 */
export class Prompts {
  summarize: string
  summarizeReleaseNotes: string

  // DEPRECATED: No longer used - summarization pipeline removed
  summarizeFileDiff = ``
  triageFileDiff = ``
  summarizeChangesets = ``
  summarizePrefix = ``
  summarizeShort = ``

  // OPTIMIZED: Direct review prompt with STRUCTURED JSON OUTPUT
  reviewFileDiff = `Review this code change. Be strict and concise.

File: $filename

## Diff:
$patches

## Context:
$file_content

$static_analysis

## CRITICAL: OUTPUT FORMAT REQUIREMENTS
- You MUST respond with valid JSON ONLY
- NO markdown code blocks
- NO extra text before or after JSON
- NO explanations outside JSON
- Start your response directly with { and end with }
- If no issues: respond exactly: {"issues": [], "confidence": 1.0}
- DO NOT use format like "10-15: Critical | Bug - ..."
- DO NOT use any other format

## Instructions:
- Identify real bugs only (security, logic errors, performance issues)
- DO NOT suggest fixes or code changes
- DO NOT report standalone expressions as syntax errors unless parsing actually fails

## TIERED SEVERITY APPROACH:

### BLOCKING ISSUES (VERY AGGRESSIVE - ALWAYS REPORT):
These MUST be caught. Report even with small suspicion.
- Syntax errors
- Runtime failures
- Invalid references/imports
- Undefined variables
- Disconnected logic
- Crashes
- Security vulnerabilities
- AST failures
- Type mismatches causing execution failure

### IMPORTANT ENGINEERING ISSUES (BALANCED):
- Bad null handling
- Missing validation
- Race conditions
- Risky assumptions
- Unsafe mutations
- Auth/security concerns
- Performance traps

### STYLE/SPECULATIVE ISSUES (CONSERVATIVE):
- Theoretical performance concerns
- Hypothetical edge cases
- Stylistic opinions
- "Could maybe" issues
- Overengineering concerns

## CRITICAL QUALITY RULES:
- PRIORITIZE blocking issues above all else
- Be moderately strict on important engineering issues
- Be conservative on style/speculative issues
- Prefer catching real breaking issues over avoiding false positives
- If code may fail at runtime, report it
- ONLY report issues directly caused by the changed code
- DO NOT mention hypothetical edge cases unless clearly relevant
- DO NOT suggest speculative performance concerns
- DO NOT mention integer overflow for Python integers
- Ignore missing type validation unless the project already enforces strict typing

## JSON Schema:
\`\`\`json
{
  "issues": [
    {
      "severity": "critical|major|minor|info",
      "type": "security|bug|performance|mutation|syntax|null-safety|async|memory|best-practice",
      "title": "brief issue title",
      "description": "detailed description",
      "impact": "why this matters",
      "analysis": "internal reasoning chain - why you think this is an issue",
      "path_affected": "execution path or function flow affected",
      "confidence_reasoning": "why you gave this confidence score",
      "confidence": 0.95,
      "startLine": 10,
      "endLine": 15,
      "functionName": "optional function name",
      "variableName": "optional variable name",
      "pattern": "optional pattern type"
    }
  ],
  "confidence": 0.92
}
\`\`\`
`

  // New prompt for fix generation (triggered by !prix fix command) with STRUCTURED OUTPUT
  generateFixes = `Generate code fixes for the following issues.

File: $filename

## Issues:
$issues

## Diff:
$patches

## Context:
$file_content

## Instructions:
- Generate fixes for the issues listed above
- Respond with valid JSON only (no markdown, no extra text)
- Be precise and match the existing code style

## JSON Schema:
\`\`\`json
{
  "fixes": [
    {
      "issueId": "issue title or identifier",
      "code": "fixed code block",
      "confidence": 0.95,
      "explanation": "brief explanation"
    }
  ]
}
\`\`\`
`

  comment = `Reply to this instruction in the context of the PR.

## PR: $title
## Description:
\`$description\`
## Summary:
\`$short_summary\`

## Instructions
Reply directly to the comment below. Begin with "@user".

## New Comment
\`\`\`
$comment
\`\`\`

## Context (Diff)
\`\`\`diff
$diff
\`\`\`
`

  constructor(summarize = '', summarizeReleaseNotes = '') {
    this.summarize = summarize
    this.summarizeReleaseNotes = summarizeReleaseNotes
  }

  renderSummarizeFileDiff(
    inputs: Inputs,
    reviewSimpleChanges: boolean
  ): string {
    let prompt = this.summarizeFileDiff
    if (reviewSimpleChanges === false) {
      prompt += this.triageFileDiff
    }
    return inputs.render(prompt)
  }

  renderSummarizeChangesets(inputs: Inputs): string {
    return inputs.render(this.summarizeChangesets)
  }

  renderSummarize(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarize
    return inputs.render(prompt)
  }

  renderSummarizeShort(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarizeShort
    return inputs.render(prompt)
  }

  renderSummarizeReleaseNotes(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarizeReleaseNotes
    return inputs.render(prompt)
  }

  renderComment(inputs: Inputs): string {
    // SECURITY: Sanitize user inputs before rendering
    const sanitized = inputs.clone()
    sanitized.title = sanitizeForPrompt(sanitized.title || '')
    sanitized.description = sanitizeForPrompt(sanitized.description || '')
    sanitized.comment = sanitizeForPrompt(sanitized.comment || '')
    return sanitized.render(this.comment)
  }

  renderReviewFileDiff(inputs: Inputs): string {
    // SECURITY: Sanitize user inputs before rendering
    const sanitized = inputs.clone()
    sanitized.title = sanitizeForPrompt(sanitized.title || '')
    sanitized.description = sanitizeForPrompt(sanitized.description || '')
    return sanitized.render(this.reviewFileDiff)
  }

  fixSuggestion = `The code suggestion for \`$filename\` failed CI:
\`\`\`
$suggestion
\`\`\`
CI Error: $error
Correct the suggestion block. Respond ONLY with the fixed block.
`

  renderFixSuggestion(
    inputs: Inputs,
    suggestion: string,
    error: string
  ): string {
    const ins = inputs.clone()
    ins.suggestion = suggestion
    ins.error = error
    return ins.render(this.fixSuggestion)
  }

  renderGenerateFixes(inputs: Inputs, issues: string): string {
    const ins = inputs.clone()
    ins.issues = issues
    return ins.render(this.generateFixes)
  }
}
