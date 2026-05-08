/**
 * GITHUB COMMENTS
 *
 * Posts comments to pull requests.
 * Rendering only - no text mutation.
 */

import {ReviewIssue} from '../core/schema'

export const COMMENT_TAG = '<!-- This is an auto-generated comment by PRIX AI -->'
export const COMMENT_GREETING = '## 🤖 PRIX AI Review'
export const PRIX_FOOTER = `---
💡 Reviewed by **PRIX AI**  
🚀 https://prixai.xyz
`

export interface CommentContext {
  owner: string
  repo: string
  pullNumber: number
  octokit: any
}

export async function createReviewComment(
  context: CommentContext,
  issue: ReviewIssue,
  filename: string,
  startLine: number,
  endLine: number,
): Promise<void> {
  const severityEmoji = {
    critical: '🔴',
    major: '🟠',
    minor: '🟡',
    info: '🔵'
  }[issue.severity]

  const severityLabel = {
    critical: 'Critical',
    major: 'Major',
    minor: 'Minor',
    info: 'Info'
  }[issue.severity]

  const typeLabel = issue.type.charAt(0).toUpperCase() + issue.type.slice(1)

  const body = `${COMMENT_GREETING}

${severityEmoji} **${issue.title}**
${severityLabel} ${typeLabel}

**File:** \`${filename}\` | **Lines:** ${startLine}-${endLine}

---

## Summary

${issue.summary}

---

## Technical Details

${issue.technicalDetails}

---

## Why This Matters

${issue.impact}

---

## Recommended Fix

${issue.fixRecommendation}

---

## AI Fix Prompt

\`\`\`ts
${issue.fixPrompt}
\`\`\`

---

**Confidence:** ${Math.round(issue.confidence * 100)}%  
**Certainty:** ${issue.certainty}  
**Risk Level:** ${issue.riskLevel}

${PRIX_FOOTER}

${COMMENT_TAG}`

  await context.octokit.pulls.createReviewComment({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullNumber,
    body,
    commit_id: '', // Will be set by caller
    path: filename,
    start_line: startLine,
    end_line: endLine
  })
}

export async function createSummaryComment(
  context: CommentContext,
  issues: ReviewIssue[],
): Promise<void> {
  const severityCounts = {
    critical: issues.filter(i => i.severity === 'critical').length,
    major: issues.filter(i => i.severity === 'major').length,
    minor: issues.filter(i => i.severity === 'minor').length,
    info: issues.filter(i => i.severity === 'info').length
  }

  let summary = `${COMMENT_GREETING}

## 📊 Review Summary

Found **${issues.length}** issue(s):
`

  if (severityCounts.critical > 0) {
    summary += `- 🔴 **${severityCounts.critical}** Critical\n`
  }
  if (severityCounts.major > 0) {
    summary += `- 🟠 **${severityCounts.major}** Major\n`
  }
  if (severityCounts.minor > 0) {
    summary += `- 🟡 **${severityCounts.minor}** Minor\n`
  }
  if (severityCounts.info > 0) {
    summary += `- 🔵 **${severityCounts.info}** Info\n`
  }

  summary += `\n${PRIX_FOOTER}\n\n${COMMENT_TAG}`

  await context.octokit.issues.createComment({
    owner: context.owner,
    repo: context.repo,
    issue_number: context.pullNumber,
    body: summary
  })
}
