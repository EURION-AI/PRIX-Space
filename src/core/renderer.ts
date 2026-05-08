/**
 * DETERMINISTIC UI RENDERER
 *
 * Maps JSON fields to GitHub markdown.
 * No text mutation. No heuristic generation. No rewriting.
 * The LLM generates the content; the renderer displays it cleanly.
 */

import {ReviewIssue} from './schema'

export function renderReviewComment(issue: ReviewIssue): string {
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
  const confidencePercent = Math.round(issue.confidence * 100)

  let markdown = `${severityEmoji} **${issue.title}**
${severityLabel} ${typeLabel}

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

**Confidence:** ${confidencePercent}%  
**Certainty:** ${issue.certainty}  
**Risk Level:** ${issue.riskLevel}

---

🤖 Reviewed by **PRIX AI**  
🚀 https://prixai.xyz`

  return markdown
}

export function renderSummary(issues: ReviewIssue[]): string {
  if (issues.length === 0) {
    return '✅ No issues found. Code looks good!'
  }

  const severityCounts = {
    critical: issues.filter(i => i.severity === 'critical').length,
    major: issues.filter(i => i.severity === 'major').length,
    minor: issues.filter(i => i.severity === 'minor').length,
    info: issues.filter(i => i.severity === 'info').length
  }

  let summary = `## 🤖 PRIX AI Review Summary

Found **${issues.length}** issue(s):\n\n`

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

  return summary
}
