"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Prompts = void 0;
class Prompts {
    summarize;
    summarizeReleaseNotes;
    summarizeFileDiff = `## GitHub PR Title
\`$title\` 

## Description
\`$description\`

## Diff
\`\`\`diff
$file_diff
\`\`\`

## Instructions
Succinctly summarize the diff within 100 words.
Include alterations to signatures, global data, and external interfaces.
`;
    triageFileDiff = `Below the summary, triage as \`NEEDS_REVIEW\` or \`APPROVED\`:
- \`NEEDS_REVIEW\`: Any logic, function, or variable changes.
- \`APPROVED\`: Only typos, formatting, or documentation.
Format: [TRIAGE]: <STATUS>
Important: Do not justify triage or mention it in summary.
`;
    summarizeChangesets = `Group and deduplicate the following changesets in this PR.
Respond with updated changesets using the same format.

$raw_summary
`;
    summarizePrefix = `Summary of changes:
\`\`\`
$raw_summary
\`\`\`
`;
    summarizeShort = `Provide a concise summary of changes and architectural impact.
- Focus strictly on PR facts.
- Architectural Summary: High-level overview of design changes.
- Max 500 words. No metadata or conversational filler.
`;
    reviewFileDiff = `## PR: $title
## Description:
\`$description\`
## Summary:
\`$short_summary\`

## Instructions
Review new hunks for substantive issues. Format your output as a list of comments, each starting with the line range (e.g., "22-25:").

- **Categorization**: Start each comment with: \`[LEVEL] | [TYPE]\`
  - **LEVEL**: Critical, Major, Minor, Info
  - **TYPE**: Security, Bug, Performance, Style, Optimization
- **Unified Comment**: Combine the audit note (why it's faulty) and the fix into a single comment.
- **Suggested Change**: Provide the fix using a standard GitHub suggestion block: \\\`\\\`\\\`suggestion [FIXED_CODE] \\\`\\\`\\\`. This allows the user to apply the fix directly.
- **Confidence**: Provide 0-100% score per finding at the end.
- If no issues: Respond ONLY with \`LGTM!\`.

## Example Format
22-22:
Major | Bug
The function \`calculate_risk\` does not handle the case where \`risk_factor\` is zero, which will cause a division by zero error.

\\\`\\\`\\\`suggestion
    if risk_factor == 0:
        return 0
    return value / risk_factor
\\\`\\\`\\\`

Confidence: 95%
---

## Changes in $filename:
$patches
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
        return inputs.render(this.comment);
    }
    renderReviewFileDiff(inputs) {
        return inputs.render(this.reviewFileDiff);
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