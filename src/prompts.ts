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

  // OPTIMIZED: Direct review prompt - concise format with tiered severity-aware approach
  // REMOVED: Fix suggestions to save tokens - fixes only generated via !prix fix command
  reviewFileDiff = `Review this code change. Be strict and concise.

File: $filename

## Diff:
$patches

## Context:
$file_content

$static_analysis

## Instructions:
- Identify real bugs only (security, logic errors, performance issues)
- DO NOT suggest fixes or code changes
- Respond with a JSON object containing a list of issues.
- Each issue MUST include: startLine, endLine, severity, type, title, description, and impact (why it matters).
- If no issues are found, respond with "LGTM".

## JSON Format:
\`\`\`json
{
  "issues": [
    {
      "startLine": 10,
      "endLine": 12,
      "severity": "critical",
      "type": "bug",
      "title": "Short title",
      "description": "Detailed description",
      "impact": "Why this matters: specific consequence of this bug",
      "confidence": 0.9
    }
  ],
  "confidence": 0.9
}
\`\`\`

## Fallback Format (if JSON is not possible):
"[startLine-endLine]: [LEVEL] | [TYPE] - [issue title]. IMPACT: [why it matters]"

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

Levels: Critical, Major, Minor, Info
Types: Security, Bug, Performance, Syntax, Mutation, Null-Safety, Async, Logic, Memory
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
