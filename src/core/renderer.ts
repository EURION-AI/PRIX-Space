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

  let markdown = String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96) + 'txt id="' + issue.file + '-' + issue.startLine + '"' + '\n' +
severityEmoji + ' **' + severityLabel + ' ' + typeLabel + '**\n' +
issue.title + '\n\n' +
'## 🧠 Analysis\n' +
issue.summary + '\n\n' +
'## 🔧 Technical Details\n' +
issue.technicalDetails + '\n\n' +
'## ⚡ Why This Matters\n' +
issue.impact + '\n\n' +
'## 🛠 Recommended Fix\n' +
issue.fixRecommendation + '\n\n' +
'## 🤖 AI Assistant\n' +
String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96) + getFileLanguage(issue.file) + '\n' +
issue.fixPrompt + '\n' +
String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96) + '\n\n' +
'---\n' +
'**Confidence:** ' + confidencePercent + '%  \n' +
'**Certainty:** ' + issue.certainty + '  \n' +
'**Risk Level:** ' + issue.riskLevel + '\n\n' +
'🤖 **Reviewed by PRIX AI**  \n' +
'🚀 https://prixai.xyz\n' +
String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96)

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

  let summary = '🤖 **PRIX AI Review**\n\n'
summary += '## 📊 Review Summary\n\n'
summary += 'Found **' + issues.length + '** issue(s):\n\n'
summary += '🔴 Critical: ' + severityCounts.critical + '\n'
summary += '🟠 Major: ' + severityCounts.major + '\n'
summary += '🟡 Minor: ' + severityCounts.minor + '\n'
summary += '🔵 Info: ' + severityCounts.info + '\n\n'
summary += '## 📂 Files Affected\n'
for (const file of filesAffected) {
  summary += '- ' + file + '\n'
}
summary += '\n## 🧠 Key Findings\n'
for (const finding of keyFindings) {
  summary += '- ' + finding + '\n'
}
summary += '\n## 🛠 Master AI Fix Prompt\n\n'
summary += String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96) + 'txt' + '\n'
summary += 'Review and fix all issues identified in this PR.\n\n'
summary += 'Requirements:\n'
summary += '- Preserve existing functionality\n'
summary += '- Maintain project coding style\n'
summary += '- Avoid modifying unrelated logic\n'
summary += '- Handle edge cases safely\n'
summary += '- Ensure tests continue passing\n\n'
summary += 'Files requiring attention:\n'
for (const file of filesAffected) {
  summary += '- ' + file + '\n'
}
summary += '\nKey issues:\n'
const keyIssues = issues.slice(0, 5)
for (const issue of keyIssues) {
  summary += '- ' + issue.severity + ' ' + issue.type + ': ' + issue.title + '\n'
}
if (issues.length > 5) {
  summary += '- ... and ' + (issues.length - 5) + ' more\n'
}
summary += '\n💡 Reviewed by PRIX AI\n'
summary += '🚀 https://prixai.xyz\n'
summary += String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96) + '\n\n'
summary += '---\n\n'

  return summary
}
