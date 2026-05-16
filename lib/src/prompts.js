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
    reviewFileDiff = `Review this code change. Return bugs, security issues, and logic errors only.

File: $filename

## Diff:
$patches

$static_analysis

## Rules:
Output ONE JSON object per line — no markdown, no arrays, no extra text.
{"startLine":1,"endLine":3,"severity":"critical|major|minor","type":"syntax|security|logic|performance","title":"Short title","description":"What's wrong","impact":"Why it matters","confidence":0.95}

## Priority:
Syntax errors, runtime failures, security vulns, missing imports, null errors, race conditions. Then logic errors, performance issues.

## Do NOT flag:
- \`alternates.types\` in metadata exports — this is standard Next.js metadata API, not a bug
- \`request.url\` usage in middleware files — Next.js middleware requires request.url for routing
- \`await params\` without try-catch — Next.js 14+ requires awaiting dynamic params; this is by-design
- \`text/plain\` Content-Type for \`llms.txt\` files — per llms.txt spec, plain text is correct
- Single-line functions without braces — valid modern JS style
- Trailing commas — standard Prettier formatting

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
        // SECURITY: Sanitize user inputs before rendering
        const sanitized = inputs.clone();
        sanitized.title = sanitizeForPrompt(sanitized.title || '');
        sanitized.description = sanitizeForPrompt(sanitized.description || '');
        sanitized.comment = sanitizeForPrompt(sanitized.comment || '');
        return sanitized.render(this.comment);
    }
    renderReviewFileDiff(inputs) {
        // SECURITY: Sanitize user inputs before rendering
        // Bug Fix #2: Preserve file_content and static_analysis for template interpolation
        const sanitized = inputs.clone();
        sanitized.title = sanitizeForPrompt(sanitized.title || '');
        sanitized.description = sanitizeForPrompt(sanitized.description || '');
        // CRITICAL: Temporarily store file content and static analysis before sanitization
        // These are not user-controlled inputs (they come from the repo), so we preserve them
        const preservedFileContent = sanitized.fileContent || '';
        const preservedStaticAnalysis = sanitized.staticAnalysis || '';
        // Perform render - this will use the preserved values
        let rendered = sanitized.render(this.reviewFileDiff);
        // Bug Fix #2: Ensure placeholders are replaced even if sanitization removed them
        // Replace any remaining literal placeholders with actual content
        if (rendered.includes('$file_content')) {
            console.log('PROMPT_VALIDATION', {
                hasLiteralFileContentPlaceholder: true,
                action: 'replacing_with_actual_content',
                contentLength: preservedFileContent.length
            });
            rendered = rendered.replace(/\$file_content/g, preservedFileContent);
        }
        if (rendered.includes('$static_analysis')) {
            console.log('PROMPT_VALIDATION', {
                hasLiteralFileContentPlaceholder: true,
                action: 'replacing_with_actual_analysis',
                analysisLength: preservedStaticAnalysis.length
            });
            rendered = rendered.replace(/\$static_analysis/g, preservedStaticAnalysis);
        }
        // Bug Fix #3: Final token cap - truncate if still over 6k tokens
        const MAX_PROMPT_CHARS = 18000; // Approximate for 6k tokens (3 chars per token avg)
        if (rendered.length > MAX_PROMPT_CHARS) {
            console.log('PROMPT_SIZE_CAP', {
                originalLength: rendered.length,
                originalTokens: Math.floor(rendered.length / 3),
                action: 'truncating_to_6k_tokens'
            });
            // Pass 1: Try to truncate the file content section
            const fileContentMatch = rendered.match(/(## Context:\s*)[\s\S]*?(?=\n## |$)/);
            if (fileContentMatch) {
                const contextStart = rendered.indexOf(fileContentMatch[0]);
                const beforeContext = rendered.substring(0, contextStart);
                const afterContext = rendered.substring(contextStart + fileContentMatch[0].length);
                const truncatedContext = '## Context:\n[File content truncated to meet token limit - review patch only]\n';
                rendered = beforeContext + truncatedContext + afterContext;
            }
            // Pass 2: If STILL over limit (giant patches), force hard cut
            if (rendered.length > MAX_PROMPT_CHARS) {
                console.log('PROMPT_HARD_CUT', {
                    afterContextTruncation: rendered.length,
                    action: 'force_truncating_to_max_chars'
                });
                rendered =
                    rendered.substring(0, MAX_PROMPT_CHARS) +
                        '\n\n[Prompt hard-truncated — patches exceeded token limit]';
            }
        }
        // Final validation log
        console.log('PROMPT_VALIDATION', {
            hasLiteralFileContentPlaceholder: rendered.includes('$file_content'),
            hasLiteralStaticAnalysisPlaceholder: rendered.includes('$static_analysis'),
            finalLength: rendered.length,
            estimatedTokens: Math.floor(rendered.length / 3)
        });
        return rendered;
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