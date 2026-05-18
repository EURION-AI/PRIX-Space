export const ISSUE_ICON = '⚠️'

export const COMMENT_GREETING = '## 🤖 PRIX AI Review'

export const COMMENT_TAG =
  '<!-- This is an auto-generated comment by PRIX AI -->'

export const COMMENT_REPLY_TAG =
  '<!-- This is an auto-generated reply by PRIX AI -->'

export const SUMMARIZE_TAG =
  '<!-- This is an auto-generated comment: summarize by PRIX AI -->'

export const IN_PROGRESS_START_TAG =
  '<!-- This is an auto-generated comment: summarize review in progress by PRIX AI -->'

export const IN_PROGRESS_END_TAG =
  '<!-- end of auto-generated comment: summarize review in progress by PRIX AI -->'

export const DESCRIPTION_START_TAG =
  '<!-- This is an auto-generated comment: release notes by PRIX AI -->'
export const DESCRIPTION_END_TAG =
  '<!-- end of auto-generated comment: release notes by PRIX AI -->'

export const RAW_SUMMARY_START_TAG =
  '<!-- This is an auto-generated comment: raw summary by PRIX AI -->\n<!--\n'
export const RAW_SUMMARY_END_TAG =
  '-->\n<!-- end of auto-generated comment: raw summary by PRIX AI -->'

export const SHORT_SUMMARY_START_TAG =
  '<!-- This is an auto-generated comment: short summary by PRIX AI -->\n<!--\n'
export const SHORT_SUMMARY_END_TAG =
  '-->\n<!-- end of auto-generated comment: short summary by PRIX AI -->'

export const COMMIT_ID_START_TAG = '<!-- commit_ids_reviewed_start -->'
export const COMMIT_ID_END_TAG = '<!-- commit_ids_reviewed_end -->'

export const PRIX_FOOTER = `---
> If you are facing any issues, report to us at [support@prixai.xyz](mailto:support@prixai.xyz) or [https://www.prixai.xyz/feedback](https://www.prixai.xyz/feedback)
💡 Fixed or reviewed by **PRIX AI**  
🚀 [prixai.xyz](https://prixai.xyz)`

export function buildParserFailedMsg(
  filesAndChanges: Array<
    [string, string, string, Array<[number, number, string]>]
  >,
  parserFailureCount: number,
  reviewsSkipped: string[]
): string {
  const reviewedFiles = filesAndChanges.map(([f]) => `- \`${f}\``).join('\n')
  const skipped =
    reviewsSkipped.length > 0
      ? `\n\nSkipped generated files:\n${reviewsSkipped.map(f => `- ${f}`).join('\n')}`
      : ''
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
🚀 [prixai.xyz](https://prixai.xyz)`
}

export function buildNoIssuesMsg(
  filesAndChanges: Array<
    [string, string, string, Array<[number, number, string]>]
  >,
  reviewsSkipped: string[]
): string {
  const reviewedFiles = filesAndChanges.map(([f]) => `- \`${f}\``).join('\n')
  const skipped =
    reviewsSkipped.length > 0
      ? `\n\nSkipped generated files:\n${reviewsSkipped.map(f => `- ${f}`).join('\n')}`
      : ''
  return `## 🤖 PRIX AI Review

✅ No significant issues detected in reviewed source files.

Reviewed:
${reviewedFiles}${skipped}

The current changes appear safe and production-ready based on static analysis.

---

> If you are facing any issues, report to us at [support@prixai.xyz](mailto:support@prixai.xyz) or [https://www.prixai.xyz/feedback](https://www.prixai.xyz/feedback)

💡 Fixed or reviewed by **PRIX AI**  
🚀 [prixai.xyz](https://prixai.xyz)`
}
