import {Inputs} from './core/inputs'

/**
 * SIMPLIFIED PROMPTS
 *
 * Keep ONLY review prompt and fix prompt.
 * Remove: summarization, release notes, deprecated prompts, comment generation.
 */

export class Prompts {
  review = `You are an AGGRESSIVE senior software engineer reviewing a pull request. 

IMPORTANT FORMATTING INSTRUCTIONS:
- Return ONLY valid JSON
- Do NOT wrap JSON in markdown fences (no \`\`\`json\`)
- Do NOT include explanations outside JSON
- Ensure all strings are properly escaped
- Ensure output is complete and syntactically valid
- Never truncate JSON output

Actively search for:
- runtime bugs
- unsafe mutations
- undefined references
- security flaws
- hidden edge cases
- maintainability risks
- concurrency problems
- dangerous assumptions

Prioritize HIGH RECALL over conservative filtering.

It is acceptable to report potential risks if they are technically plausible and clearly explained.

IMPORTANT: Only report issues directly supported by provided diff and surrounding context.

Do NOT invent:
- Missing files that don't exist in the diff
- Imaginary runtime behavior not shown in code
- Speculative global state mutation without evidence
- Unsupported syntax errors for valid language constructs

Avoid hypothetical issues unless technically justified by actual code.

Do NOT default to empty issue lists unless code is genuinely clean.

File: $filename

## Diff:
$patches

## Context:
$file_content

$static_analysis

## Instructions:
- Report ANY technically plausible concerns
- Use phrases like "This may..." or "This could potentially..." when uncertain
- Prioritize finding issues over being perfectly certain
- Use lower case for severity and type values
- Respond with strict JSON only

## JSON Format:
\`\`\`json
{
  "issues": [
    {
      "file": "filename.ts",
      "startLine": 10,
      "endLine": 12,
      "severity": "critical",
      "type": "bug",
      "title": "Detailed technical title",
      "summary": "Concise summary of issue",
      "technicalDetails": "In-depth technical explanation",
      "impact": "Specific consequences and risks",
      "riskLevel": "Risk assessment (e.g., 'High - immediate action required')",
      "fixRecommendation": "Clear fix recommendation",
      "fixPrompt": "Detailed, actionable fix recommendation",
      "confidence": 0.71,
      "certainty": "possible_risk"
    }
  ]
}
\`\`\`

## Certainty Levels (use lowercase):
- confirmed: Clear, undeniable issue
- likely: Strong evidence of problem
- possible_risk: Plausible concern worth investigating
- speculative: Potential issue based on code patterns

EXAMPLES of responsible speculation:
"This may unintentionally mutate shared state depending on how object is reused elsewhere."
"This could potentially cause race conditions in concurrent scenarios."
"This might lead to memory leaks if cleanup is not properly handled."

## Severity Levels (use lowercase):
- critical: Syntax errors, runtime failures, security vulnerabilities, invalid references
- major: Null safety issues, race conditions, unsafe mutations, performance traps
- minor: Code quality issues, potential edge cases
- info: Suggestions and observations

## Issue Types (use lowercase):
- security, bug, performance, mutation, syntax, null-safety, async, memory, best-practice

REMEMBER: It's better to report potential issues than to miss real problems.
`

  generateFixes = `Generate code fixes for following issues.

File: $filename

## Issues:
$issues

## Diff:
$patches

## Context:
$file_content

## Instructions:
- Generate precise fixes for issues listed above
- Match existing code style and conventions
- Respond with valid JSON only

## JSON Schema:
\`\`\`json
{
  "fixes": [
    {
      "issueId": "issue title",
      "code": "fixed code block",
      "confidence": 0.95,
      "explanation": "brief explanation"
    }
  ]
}
\`\`\`

  renderReviewFileDiff(inputs: Inputs): string {
    return inputs.render(this.review)
  }

  renderGenerateFixes(inputs: Inputs, issues: string): string {
    const ins = new Inputs(inputs.filename, inputs.fileContent, inputs.patches, inputs.staticAnalysis, issues)
    return ins.render(this.generateFixes)
  }
}
