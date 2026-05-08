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

  let body = COMMENT_GREETING + '\n\n' +
severityEmoji + ' **' + issue.title + '**\n' +
severityLabel + ' ' + typeLabel + '\n\n' +
'**File:** `' + filename + '` | **Lines:** ' + startLine + '-' + endLine + '\n\n' +
'---\n\n' +
'## Summary\n\n' +
issue.summary + '\n\n' +
'---\n\n' +
'## Technical Details\n\n' +
issue.technicalDetails + '\n\n' +
'---\n\n' +
'## Why This Matters\n\n' +
issue.impact + '\n\n' +
'---\n\n' +
'## Recommended Fix\n\n' +
issue.fixRecommendation + '\n\n' +
'---\n\n' +
'## AI Fix Prompt\n\n' +
String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96) + 'ts\n' +
issue.fixPrompt + '\n' +
String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96) + '\n\n' +
'---\n\n' +
'**Confidence:** ' + Math.round(issue.confidence * 100) + '%  \n' +
'**Certainty:** ' + issue.certainty + '  \n' +
'**Risk Level:** ' + issue.riskLevel + '\n\n' +
PRIX_FOOTER + '\n\n' +
COMMENT_TAG

  await context.octokit.pulls.createReviewComment({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullNumber,
    body,
    commit_id: '', // Will be set by caller
    path: filename,
    position: {
      line: startLine,
      path: filename
    }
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

  let summary = COMMENT_GREETING + '\n\n' +
'## 📊 Review Summary\n\n' +
'Found **' + issues.length + '** issue(s):\n\n'

  if (severityCounts.critical > 0) {
    summary += '- 🔴 **' + severityCounts.critical + '** Critical\n'
  }
  if (severityCounts.major > 0) {
    summary += '- 🟠 **' + severityCounts.major + '** Major\n'
  }
  if (severityCounts.minor > 0) {
    summary += '- 🟡 **' + severityCounts.minor + '** Minor\n'
  }
  if (severityCounts.info > 0) {
    summary += '- 🔵 **' + severityCounts.info + '** Info\n'
  }

  // Add affected files
  const affectedFiles = [...new Set(issues.map(i => i.file))]
  summary += '\n## 📂 Files Affected\n'
  for (const file of affectedFiles) {
    summary += '- ' + file + '\n'
  }

  // Add key issues
  summary += '\n## 🔍 Key Issues\n'
  const keyIssues = issues.slice(0, 5)
  for (const issue of keyIssues) {
    const severityEmoji = {
      critical: '🔴',
      major: '🟠', 
      minor: '🟡',
      info: '🔵'
    }[issue.severity]
    summary += severityEmoji + ' **' + issue.severity + ' ' + issue.type + ':** ' + issue.title + '\n'
  }
  if (issues.length > 5) {
    summary += '- ... and ' + (issues.length - 5) + ' more\n'
  }

  summary += '\n' + PRIX_FOOTER + '\n\n' + COMMENT_TAG

  await context.octokit.issues.createComment({
    owner: context.owner,
    repo: context.repo,
    issue_number: context.pullNumber,
    body: summary
  })
}
