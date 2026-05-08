/**
 * PREMIUM AI REVIEW RENDERER
 *
 * Creates rich, hierarchical GitHub comments with AI personality.
 * Enhanced structure with visual hierarchy and expert insights.
 */

import {ReviewIssue} from './schema'

// Helper function to detect file language
function getFileLanguage(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase()
  if (['js', 'jsx', 'ts', 'tsx'].includes(ext || '')) return 'javascript'
  if (['py', 'pyx'].includes(ext || '')) return 'python'
  if (['java', 'kt', 'scala'].includes(ext || '')) return 'java'
  if (['cpp', 'cc', 'cxx'].includes(ext || '')) return 'cpp'
  if (['c', 'h'].includes(ext || '')) return 'c'
  if (['go'].includes(ext || '')) return 'go'
  if (['rs'].includes(ext || '')) return 'rust'
  return 'text'
}

export function renderReviewComment(issue: ReviewIssue): string {
  const severityEmoji = {
    critical: 'ðŸ”´',
    major: 'ðŸŸ ',
    minor: 'ðŸŸ¡',
    info: 'ðŸ”µ'
  }[issue.severity]

  const severityLabel = {
    critical: 'Critical',
    major: 'Major',
    minor: 'Minor',
    info: 'Info'
  }[issue.severity]

  const typeLabel = issue.type.charAt(0).toUpperCase() + issue.type.slice(1)
  const confidencePercent = Math.round(issue.confidence * 100)

  let markdown = `\`\`\`txt id="${issue.file}-${issue.startLine}"
${severityEmoji} **${severityLabel} ${typeLabel}**
${issue.title}

## ðŸ§  Analysis
${issue.summary}

## ðŸ”§ Technical Details
${issue.technicalDetails}

## âš¡ Why This Matters
${issue.impact}

## ðŸ›  Recommended Fix
${issue.fixRecommendation}

## ðŸ¤– AI Assistant
\`\`\`${getFileLanguage(issue.file)}
${issue.fixPrompt}
\`\`

---
**Confidence:** ${confidencePercent}%  
**Certainty:** ${issue.certainty}  
**Risk Level:** ${issue.riskLevel}

ðŸ¤– **Reviewed by PRIX AI**  
ðŸš€ https://prixai.xyz
\`\`\`

  return markdown
}

export function renderSummary(issues: ReviewIssue[]): string {
  if (issues.length === 0) {
    return 'âœ… No issues found. Code looks good!'
  }

  const severityCounts = {
    critical: issues.filter(i => i.severity === 'critical').length,
    major: issues.filter(i => i.severity === 'major').length,
    minor: issues.filter(i => i.severity === 'minor').length,
    info: issues.filter(i => i.severity === 'info').length
  }

  // Get unique files affected
  const filesAffected = [...new Set(issues.map(i => i.file))]

  // Analyze key findings
  const keyFindings = []
  if (issues.some(i => i.type === 'bug' && i.severity === 'critical')) {
    keyFindings.push('Critical runtime bugs detected')
  }
  if (issues.some(i => i.type === 'mutation')) {
    keyFindings.push('Unsafe object mutation patterns detected')
  }
  if (issues.some(i => i.type === 'null-safety')) {
    keyFindings.push('Potential null safety issues detected')
  }
  if (issues.some(i => i.type === 'syntax')) {
    keyFindings.push('Syntax reliability concerns detected')
  }
  if (issues.some(i => i.type === 'security')) {
    keyFindings.push('Security vulnerabilities identified')
  }

  let summary = `ðŸ¤– **PRIX AI Review**

## ðŸ“Š Review Summary

Found **${issues.length}** issue(s):

ðŸ”´ Critical: ${severityCounts.critical}
ðŸŸ  Major: ${severityCounts.major}
ðŸŸ¡ Minor: ${severityCounts.minor}
ðŸ”µ Info: ${severityCounts.info}

## ðŸ“‚ Files Affected
${filesAffected.map(file => `- ${file}`).join('\n')}

## ðŸ§  Key Findings
${keyFindings.map(finding => `- ${finding}`).join('\n')}

## ðŸ›  Master AI Fix Prompt

\`\`\`txt
Review and fix all issues identified in this PR.

Requirements:
- Preserve existing functionality
- Maintain project coding style
- Avoid modifying unrelated logic
- Handle edge cases safely
- Ensure tests continue passing

Files requiring attention:
${filesAffected.map(file => `- ${file}`).join('\n')}

Key issues:
${issues.slice(0, 5).map(issue => `- ${issue.severity} ${issue.type}: ${issue.title}`).join('\n')}${issues.length > 5 ? `\n- ... and ${issues.length - 5} more` : ''}

ðŸ’¡ Reviewed by PRIX AI
ðŸš€ https://prixai.xyz
\`\`\`

---

`

  return summary
}

