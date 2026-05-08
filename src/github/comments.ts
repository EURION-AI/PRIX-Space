/**
 * GITHUB COMMENTS
 *
 * Posts comments to pull requests.
 * Rendering only - no text mutation.
 */

import {octokit} from '../octokit'
import {repo, context} from '../context'
import {ReviewIssue} from '../core/schema'

export const COMMENT_TAG = '<!-- This is an auto-generated comment by PRIX AI -->'
export const COMMENT_GREETING = '## 🤖 PRIX AI Review'
export const PRIX_FOOTER = `---

💡 Reviewed by **PRIX AI**  
🚀 https://prixai.xyz`

export async function createReviewComment(
  issue: ReviewIssue,
  filename: string,
  startLine: number,
  endLine: number
): Promise<void> {
  const prNumber = context.payload.pull_request?.number
  if (!prNumber) {
    throw new Error('PR number not found in context')
  }

  const body = `${COMMENT_GREETING}

${issue.description}

**File:** \`${filename}\`
**Lines:** ${startLine}-${endLine}

**Impact:**
${issue.impact}

**AI Fix Prompt:**
${issue.fixPrompt}

**Confidence:** ${Math.round(issue.confidence * 100)}%

${PRIX_FOOTER}

${COMMENT_TAG}`

  await octokit.pulls.createReviewComment({
    owner: repo.owner,
    repo: repo.repo,
    pull_number: prNumber,
    body,
    commit_id: context.payload.pull_request?.head.sha || '',
    path: filename,
    start_line: startLine,
    end_line: endLine
  })
}

export async function createSummaryComment(issues: ReviewIssue[]): Promise<void> {
  const prNumber = context.payload.pull_request?.number
  if (!prNumber) {
    throw new Error('PR number not found in context')
  }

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

  await octokit.issues.createComment({
    owner: repo.owner,
    repo: repo.repo,
    issue_number: prNumber,
    body: summary
  })
}
