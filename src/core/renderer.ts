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
  const confidenceEmoji = issue.confidence >= 0.8 ? '✅' : issue.confidence >= 0.5 ? '⚠️' : '❌'
  const confidenceLevel = issue.confidence >= 0.8 ? 'High' : issue.confidence >= 0.5 ? 'Medium' : 'Low'

  // Risk level based on severity and confidence
  const riskLevel = 
    issue.severity === 'critical' && issue.confidence >= 0.8 ? '🔴 HIGH RISK' :
    issue.severity === 'major' && issue.confidence >= 0.7 ? '🟠 MEDIUM RISK' :
    issue.severity === 'critical' && issue.confidence < 0.7 ? '🟠 MEDIUM RISK' :
    '🟡 LOW RISK'

  let markdown = `${severityEmoji} ${typeLabel} | ${severityLabel}

*${issue.title}*

${issue.description}

**Confidence:** ${confidenceEmoji} **${confidenceLevel}** (${confidencePercent}%)
**Risk:** ${riskLevel}

---

### 💡 Why this matters

${issue.impact}

---

### 🤖 AI Fix Prompt

${issue.fixPrompt}

---

💡 Reviewed by **PRIX AI**  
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
