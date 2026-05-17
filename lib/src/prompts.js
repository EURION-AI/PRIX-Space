"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Prompts = void 0;
exports.sanitizeForPrompt = sanitizeForPrompt;
function sanitizeForPrompt(input) {
    if (!input)
        return '';
    return input
        .replace(/<\|.*?\|>/g, '') // strip special tokens like <|endoftext|>
        .replace(/\$system_message/gi, '') // remove system message markers
        .replace(/```[\s\S]*?```/g, '[code block removed]') // remove code blocks
        .replace(/`/g, "'") // escape backticks with single quotes
        .slice(0, 4000); // limit size to prevent token explosion
}
class Prompts {
    summarize;
    summarizeReleaseNotes;
    summarizeFileDiff = ``;
    triageFileDiff = ``;
    summarizeChangesets = ``;
    summarizePrefix = ``;
    summarizeShort = ``;
    reviewFileDiff = `Review this code change. Return bugs, security issues, and logic errors only.

File: $filename

## Diff:
$patches

$static_analysis

## Severity Guidelines:
- **critical**: Only for major security vulnerabilities (e.g., SQL injection, authorization bypass, major data leaks, access control logic inversion) or severe runtime-blocking crashes / syntax errors (e.g., compilation failures, unclosed stream memory leaks) that will definitely block production.
- **major**: For major functional bugs, API mismatches, data loss / race conditions, and broken business logic that affect core functionality but do not immediately halt the entire application.
- **minor**: For minor performance warnings, code quality suggestions, and untrustworthy input validations that do not trigger severe crash vectors.
- **info**: For stylistic changes, console logging details, naming improvements, or generic best-practice recommendations.

## Rules:
Output ONE JSON object per line — no markdown, no arrays, no extra text.
{"startLine":1,"endLine":3,"severity":"critical|major|minor|info","type":"syntax|security|logic|performance","title":"Short title","description":"What's wrong","impact":"Why it matters","confidence":0.95}

## Priority:
Syntax errors, runtime failures, security vulns, missing imports, null errors, race conditions. Then logic errors, performance issues.

## Do NOT flag:
- \`alternates.types\` in metadata exports — this is standard Next.js metadata API, not a bug
- \`request.url\` usage in middleware files — Next.js middleware requires request.url for routing
- \`await params\` without try-catch — Next.js 14+ requires awaiting dynamic params; this is by-design
- \`text/plain\` Content-Type for \`llms.txt\` files — per llms.txt spec, plain text is correct
- Single-line functions without braces — valid modern JS style
- Trailing commas — standard Prettier formatting
- Standard TypeScript type assertions using 'as' (e.g. \`x as Type\`) or \`JSON.parse(x) as Type\` — this is valid TypeScript, not an error.
- General "missing input validation" suggestions on phone, email, or simple fields unless there is an active vulnerability.
- Minor/stylistic array copies or simple optimization recommendations.
- Minor spelling mistakes or typos inside console logs or warnings.

If no issues: "LGTM"`;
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
`;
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
`;
    constructor(summarize = '', summarizeReleaseNotes = '') {
        this.summarize = summarize;
        this.summarizeReleaseNotes = summarizeReleaseNotes;
    }
    renderSummarizeFileDiff(inputs, reviewSimpleChanges) {
        let prompt = this.summarizeFileDiff;
        if (reviewSimpleChanges === false) {
            prompt += this.triageFileDiff;
        }
        return inputs.render(prompt);
    }
    renderSummarizeChangesets(inputs) {
        return inputs.render(this.summarizeChangesets);
    }
    renderSummarize(inputs) {
        const prompt = this.summarizePrefix + this.summarize;
        return inputs.render(prompt);
    }
    renderSummarizeShort(inputs) {
        const prompt = this.summarizePrefix + this.summarizeShort;
        return inputs.render(prompt);
    }
    renderSummarizeReleaseNotes(inputs) {
        const prompt = this.summarizePrefix + this.summarizeReleaseNotes;
        return inputs.render(prompt);
    }
    renderComment(inputs) {
        const sanitized = inputs.clone();
        sanitized.title = sanitizeForPrompt(sanitized.title || '');
        sanitized.description = sanitizeForPrompt(sanitized.description || '');
        sanitized.comment = sanitizeForPrompt(sanitized.comment || '');
        return sanitized.render(this.comment);
    }
    renderReviewFileDiff(inputs) {
        const sanitized = inputs.clone();
        sanitized.title = sanitizeForPrompt(sanitized.title || '');
        sanitized.description = sanitizeForPrompt(sanitized.description || '');
        return sanitized.render(this.reviewFileDiff);
    }
    fixSuggestion = `The code suggestion for \`$filename\` failed CI:
\`\`\`
$suggestion
\`\`\`
CI Error: $error
Correct the suggestion block. Respond ONLY with the fixed block.
`;
    renderFixSuggestion(inputs, suggestion, error) {
        const ins = inputs.clone();
        ins.suggestion = suggestion;
        ins.error = error;
        return ins.render(this.fixSuggestion);
    }
    renderGenerateFixes(inputs, issues) {
        const ins = inputs.clone();
        ins.issues = issues;
        return ins.render(this.generateFixes);
    }
}
exports.Prompts = Prompts;
//# sourceMappingURL=prompts.js.map