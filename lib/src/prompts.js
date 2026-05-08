"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Prompts = void 0;
exports.sanitizeForPrompt = sanitizeForPrompt;
/**
 * SECURITY: Sanitize user-controlled input to prevent prompt injection
 * Removes special tokens, escapes backticks, limits size
 */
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
/**
 * OPTIMIZED PROMPTS: Concise, direct, minimal token usage
 * Removed: verbose formatting, repeated instructions, excessive examples
 * Goal: <400 tokens per prompt, single call per file
 */
class Prompts {
    summarize;
    summarizeReleaseNotes;
    // DEPRECATED: No longer used - summarization pipeline removed
    summarizeFileDiff = ``;
    triageFileDiff = ``;
    summarizeChangesets = ``;
    summarizePrefix = ``;
    summarizeShort = ``;
<<<<<<< HEAD
    // OPTIMIZED: Direct review prompt - concise format with tiered severity-aware approach
=======
    // OPTIMIZED: Direct review prompt - concise format
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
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
- Format: "[startLine-endLine]: [LEVEL] | [TYPE] - [brief issue]"
- No issues: respond "LGTM"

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
Types: Security, Bug, Performance
`;
<<<<<<< HEAD
    // New prompt for fix generation (triggered by !prix fix command) with STRUCTURED OUTPUT
=======
    // New prompt for fix generation (triggered by !prix fix command)
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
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
<<<<<<< HEAD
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
=======
- Format each fix as: \`\`\`suggestion [FIXED_CODE] \`\`\`
- Only include the code block, no explanations
- Be precise and match the existing code style
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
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
        // SECURITY: Sanitize user inputs before rendering
        const sanitized = inputs.clone();
<<<<<<< HEAD
        sanitized.title = sanitizeForPrompt(sanitized.title || '');
        sanitized.description = sanitizeForPrompt(sanitized.description || '');
        sanitized.comment = sanitizeForPrompt(sanitized.comment || '');
=======
        sanitized.title = sanitizeForPrompt(sanitized.title);
        sanitized.description = sanitizeForPrompt(sanitized.description);
        sanitized.comment = sanitizeForPrompt(sanitized.comment);
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        return sanitized.render(this.comment);
    }
    renderReviewFileDiff(inputs) {
        // SECURITY: Sanitize user inputs before rendering
        const sanitized = inputs.clone();
<<<<<<< HEAD
        sanitized.title = sanitizeForPrompt(sanitized.title || '');
        sanitized.description = sanitizeForPrompt(sanitized.description || '');
=======
        sanitized.title = sanitizeForPrompt(sanitized.title);
        sanitized.description = sanitizeForPrompt(sanitized.description);
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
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