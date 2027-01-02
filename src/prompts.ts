import {Inputs} from './inputs'

export function sanitizeForPrompt(input: string): string {
  if (!input) return ''
  return input
    .replace(/<\|.*?\|>/g, '') // strip special tokens like <|endoftext|>
    .replace(/\$system_message/gi, '') // remove system message markers
    .replace(/```[\s\S]*?```/g, '[code block removed]') // remove code blocks
    .replace(/`/g, "'") // escape backticks with single quotes
    .slice(0, 4000) // limit size to prevent token explosion
}

export class Prompts {
  summarize: string
  summarizeReleaseNotes: string

  summarizeFileDiff = ``
  triageFileDiff = ``
  summarizeChangesets = ``
  summarizePrefix = ``
  summarizeShort = ``

  reviewFileDiff = `Review this code change. Return bugs, security issues, and logic errors only.

File: $filename

## Diff:
$patches

<!-- $related_context -->
$static_analysis
<!-- $previous_findings -->

## Evidence Rules:
- Report only issues supported by the diff or related PR context above.
- Do NOT speculate about how an imported or unseen function behaves (especially in test files). If a function's implementation is not shown and contradicts nothing visible, do NOT report it as a bug.
- Copy \`startLine\`/\`endLine\` verbatim from the numeric prefix on each diff line (e.g., \`+170:...\` -> \`startLine: 170\`). Never estimate or extrapolate line numbers.
- In JS/TS SQL template literals, \`$\${params.length}\` (double dollar) produces a parameterized Postgres placeholder like \`$3\` — NOT SQL injection. Verify the exact character immediately before \`\${\` before flagging.

## Severity (enforce strictly — do NOT under-rate security bugs on large PRs):
- **critical**: Security vulns (SQL injection in ANY language incl. Go \`fmt.Sprintf\` / Python f-strings / JS template literals, command injection / \`shell=True\`, SSRF, hardcoded secrets/keys, unsafe deserialization / \`yaml.load\` / \`eval\`, path traversal / Zip Slip, IDOR / missing auth/ownership check, destructive \`DROP TABLE\`, missing \`ENABLE ROW LEVEL SECURITY\` on new SQL tables, \`SECURITY DEFINER\` bypassing RLS, timing-unsafe secret/HMAC \`==\`), crashes / panics on untrusted input (e.g. Rust \`unwrap()\` / \`unsafe\`), data leaks, syntax errors — blocks production
- **major**: Functional bugs, breaking API mismatches, data loss, race conditions, unbounded memory/cache growth (OOM), unclosed HTTP/DB resources, broken logic
- **minor**: Performance warnings, code quality, minor input validation, type assertions
- **info**: Style, logs, typos, naming, best practices

## Confidence (DECOUPLE from severity — measure proof certainty only):
- **0.90–1.00 (High)**: Deterministic bug directly visible in the diff (even if severity is \`minor\`, e.g., missing \`.strip()\`, unescaped CRLF header, inverted condition, SQLi, HMAC \`==\`)
- **0.55–0.89 (Medium)**: Strong heuristic/behavioral defect with minor uncertainty about callers
- **0.00–0.54 (Low)**: Missing surrounding context or speculative edge case

## Format:
Output ONE JSON object per line:
{"startLine":1,"endLine":3,"severity":"critical|major|minor|info","type":"syntax|security|logic|performance","title":"","description":"","impact":"","confidence":0.95}

If no issues: "LGTM"`

  generateFixes = `Generate fixes for each issue. Return JSON only.

File: $filename

## Issues:
$issues

## Diff:
$patches

## Instructions:
Generate fixes for listed issues. Respond with valid JSON only, matching existing code style.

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
    const sanitized = inputs.clone()
    sanitized.title = sanitizeForPrompt(sanitized.title || '')
    sanitized.description = sanitizeForPrompt(sanitized.description || '')
    sanitized.comment = sanitizeForPrompt(sanitized.comment || '')
    return sanitized.render(this.comment)
  }

  renderReviewFileDiff(inputs: Inputs): string {
    const sanitized = inputs.clone()
    sanitized.title = sanitizeForPrompt(sanitized.title || '')
    sanitized.description = sanitizeForPrompt(sanitized.description || '')
    const relatedContext = inputs.relatedContext || ''
    sanitized.relatedContext = ''
    let prompt = this.reviewFileDiff
    if (inputs.previousFindings) {
      prompt = prompt.replace(
        '<!-- $previous_findings -->',
        `\n## Previously identified (avoid duplicates):\n${inputs.previousFindings}\n`
      )
    } else {
      sanitized.previousFindings = ''
    }
    const rendered = sanitized.render(prompt)
    if (relatedContext) {
      return rendered.replace(
        '<!-- $related_context -->',
        () =>
          `\n## Related PR Context (other changed files — read-only reference):\n${relatedContext}\n`
      )
    }
    return rendered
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
