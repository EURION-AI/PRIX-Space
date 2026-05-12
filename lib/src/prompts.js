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
    // MINIMAL PROMPT: Remove restrictive language that causes conservative LGTM responses
    // Focus on detection, not avoidance of false positives
    reviewFileDiff = `Find code issues in this change.

File: $filename

## Diff:
$patches

## Context:
$file_content

$static_analysis

## Task:
Find bugs, security issues, and logic errors.

## Response Format:

CRITICAL: Output ONE valid JSON object per line. NO markdown fences, NO arrays, NO extra text.
Each line is a standalone issue object. One bad line won't break the rest.

\`\`\`
{"startLine":10,"endLine":12,"severity":"major","type":"performance","title":"Brief title","description":"What's wrong","impact":"Why it matters","confidence":0.8}
{"startLine":42,"endLine":45,"severity":"critical","type":"security","title":"RCE vulnerability","description":"User input passed to eval()","impact":"Remote code execution","confidence":0.95}
\`\`\`

VIOLATION: Any response with markdown tables, bullet lists, or non-JSON content will cause review failure. JSON objects only, one per line.

## Priority Issues (ALWAYS report):
- Syntax errors
- Runtime failures
- Missing imports/variables
- Null/undefined errors
- Security vulnerabilities
- Async/await issues
- Type mismatches

## Important Issues:
- Logic errors
- Performance problems
- Bad error handling
- Race conditions

If no issues found: respond "LGTM"`;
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