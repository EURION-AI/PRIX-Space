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
    // OPTIMIZED: Direct review prompt - concise format
    reviewFileDiff = `Review this code change. Be strict and concise.

File: $filename

## Diff:
$patches

## Context:
$file_content

## Instructions:
- Identify real bugs only (security, logic errors, performance issues)
- Suggest fixes only if confident (>80% certainty)
- Format: "[startLine-endLine]: [LEVEL] | [TYPE] - [brief issue]"
- Optional: \`\`\`suggestion [FIXED_CODE] \`\`\` for confident fixes
- No issues: respond "LGTM"

Levels: Critical, Major, Minor, Info
Types: Security, Bug, Performance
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
        sanitized.title = sanitizeForPrompt(sanitized.title);
        sanitized.description = sanitizeForPrompt(sanitized.description);
        sanitized.comment = sanitizeForPrompt(sanitized.comment);
        return sanitized.render(this.comment);
    }
    renderReviewFileDiff(inputs) {
        // SECURITY: Sanitize user inputs before rendering
        const sanitized = inputs.clone();
        sanitized.title = sanitizeForPrompt(sanitized.title);
        sanitized.description = sanitizeForPrompt(sanitized.description);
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
}
exports.Prompts = Prompts;
//# sourceMappingURL=prompts.js.map