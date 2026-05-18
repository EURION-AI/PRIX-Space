"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PRIX_FOOTER = exports.COMMIT_ID_END_TAG = exports.COMMIT_ID_START_TAG = exports.SHORT_SUMMARY_END_TAG = exports.SHORT_SUMMARY_START_TAG = exports.RAW_SUMMARY_END_TAG = exports.RAW_SUMMARY_START_TAG = exports.DESCRIPTION_END_TAG = exports.DESCRIPTION_START_TAG = exports.IN_PROGRESS_END_TAG = exports.IN_PROGRESS_START_TAG = exports.SUMMARIZE_TAG = exports.COMMENT_REPLY_TAG = exports.COMMENT_TAG = exports.COMMENT_GREETING = exports.ISSUE_ICON = void 0;
exports.buildParserFailedMsg = buildParserFailedMsg;
exports.buildNoIssuesMsg = buildNoIssuesMsg;
exports.ISSUE_ICON = '⚠️';
exports.COMMENT_GREETING = '## 🤖 PRIX AI Review';
exports.COMMENT_TAG = '<!-- This is an auto-generated comment by PRIX AI -->';
exports.COMMENT_REPLY_TAG = '<!-- This is an auto-generated reply by PRIX AI -->';
exports.SUMMARIZE_TAG = '<!-- This is an auto-generated comment: summarize by PRIX AI -->';
exports.IN_PROGRESS_START_TAG = '<!-- This is an auto-generated comment: summarize review in progress by PRIX AI -->';
exports.IN_PROGRESS_END_TAG = '<!-- end of auto-generated comment: summarize review in progress by PRIX AI -->';
exports.DESCRIPTION_START_TAG = '<!-- This is an auto-generated comment: release notes by PRIX AI -->';
exports.DESCRIPTION_END_TAG = '<!-- end of auto-generated comment: release notes by PRIX AI -->';
exports.RAW_SUMMARY_START_TAG = '<!-- This is an auto-generated comment: raw summary by PRIX AI -->\n<!--\n';
exports.RAW_SUMMARY_END_TAG = '-->\n<!-- end of auto-generated comment: raw summary by PRIX AI -->';
exports.SHORT_SUMMARY_START_TAG = '<!-- This is an auto-generated comment: short summary by PRIX AI -->\n<!--\n';
exports.SHORT_SUMMARY_END_TAG = '-->\n<!-- end of auto-generated comment: short summary by PRIX AI -->';
exports.COMMIT_ID_START_TAG = '<!-- commit_ids_reviewed_start -->';
exports.COMMIT_ID_END_TAG = '<!-- commit_ids_reviewed_end -->';
exports.PRIX_FOOTER = `---
> If you are facing any issues, report to us at [support@prixai.xyz](mailto:support@prixai.xyz) or [https://www.prixai.xyz/feedback](https://www.prixai.xyz/feedback)
💡 Fixed or reviewed by **PRIX AI**  
🚀 [prixai.xyz](https://prixai.xyz)`;
function buildParserFailedMsg(filesAndChanges, parserFailureCount, reviewsSkipped) {
    const reviewedFiles = filesAndChanges.map(([f]) => `- \`${f}\``).join('\n');
    const skipped = reviewsSkipped.length > 0
        ? `\n\nSkipped generated files:\n${reviewsSkipped.map(f => `- ${f}`).join('\n')}`
        : '';
    return `## 🤖 PRIX AI Review

⚠️ **Review incomplete** — AI output could not be fully parsed

The AI model detected issues but encoding corruption or formatting errors prevented extraction. This is a known issue with certain LLM providers.

- Files reviewed: ${filesAndChanges.length}
- Files with parser errors: ${parserFailureCount}

Reviewed:
${reviewedFiles}${skipped}

---

> If you are facing any issues, report to us at [support@prixai.xyz](mailto:support@prixai.xyz) or [https://www.prixai.xyz/feedback](https://www.prixai.xyz/feedback)

💡 Fixed or reviewed by **PRIX AI**  
🚀 [prixai.xyz](https://prixai.xyz)`;
}
function buildNoIssuesMsg(filesAndChanges, reviewsSkipped) {
    const reviewedFiles = filesAndChanges.map(([f]) => `- \`${f}\``).join('\n');
    const skipped = reviewsSkipped.length > 0
        ? `\n\nSkipped generated files:\n${reviewsSkipped.map(f => `- ${f}`).join('\n')}`
        : '';
    return `## 🤖 PRIX AI Review

✅ No significant issues detected in reviewed source files.

Reviewed:
${reviewedFiles}${skipped}

The current changes appear safe and production-ready based on static analysis.

---

> If you are facing any issues, report to us at [support@prixai.xyz](mailto:support@prixai.xyz) or [https://www.prixai.xyz/feedback](https://www.prixai.xyz/feedback)

💡 Fixed or reviewed by **PRIX AI**  
🚀 [prixai.xyz](https://prixai.xyz)`;
}
//# sourceMappingURL=templates.js.map