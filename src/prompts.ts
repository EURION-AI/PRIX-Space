import {Inputs} from './core/inputs'

/**
 * SIMPLIFIED PROMPTS
 *
 * Keep ONLY review prompt and fix prompt.
 * Remove: summarization, release notes, deprecated prompts, comment generation.
 */

export class Prompts {
  review = `Review this code change. Be thorough and provide detailed analysis.

File: $filename

## Diff:
$patches

## Context:
$file_content

$static_analysis

## Instructions:
- Identify real bugs: security issues, logic errors, performance problems, runtime failures
- Provide detailed technical explanations
- Include specific impact analysis and risk assessment
- Generate comprehensive fix recommendations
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
      "description": "Comprehensive technical explanation of the issue",
      "impact": "Detailed impact analysis with specific consequences",
      "fixPrompt": "Detailed, actionable fix recommendation",
      "confidence": 0.95
    }
  ]
}
\`\`\`

## Severity Levels:
- critical: Syntax errors, runtime failures, security vulnerabilities, invalid references
- major: Null safety issues, race conditions, unsafe mutations, performance traps
- minor: Code quality issues, potential edge cases
- info: Suggestions and observations

## Issue Types:
- security, bug, performance, mutation, syntax, null-safety, async, memory, best-practice
`

  generateFixes = `Generate code fixes for the following issues.

File: $filename

## Issues:
$issues

## Diff:
$patches

## Context:
$file_content

## Instructions:
- Generate precise fixes for the issues listed above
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
`

  renderReviewFileDiff(inputs: Inputs): string {
    return inputs.render(this.review)
  }

  renderGenerateFixes(inputs: Inputs, issues: string): string {
    const ins = new Inputs(inputs.filename, inputs.fileContent, inputs.patches, inputs.staticAnalysis, issues)
    return ins.render(this.generateFixes)
  }
}
