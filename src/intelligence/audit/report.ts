import type {AuditDiffSummary, AuditFindingInput, AuditScope} from './types'

export function renderAuditMarkdown(audit: {
  repoFullName: string
  commitSha: string
  scope: AuditScope
  findings: AuditFindingInput[]
  diff?: AuditDiffSummary
  excludedPaths: string[]
  truncated: boolean
}): string {
  const counts = {critical: 0, high: 0, medium: 0, low: 0, info: 0}
  for (const f of audit.findings) counts[f.severity]++

  const lines: string[] = [
    `# PRIX Repository Health Audit — ${audit.repoFullName}`,
    '',
    `- **Commit:** \`${audit.commitSha.slice(0, 12)}\``,
    `- **Scope:** \`${audit.scope}\``,
    `- **Total findings:** ${audit.findings.length} (Critical: ${counts.critical}, High: ${counts.high}, Medium: ${counts.medium}, Low: ${counts.low}, Info: ${counts.info})`,
    audit.truncated ? '- **Coverage note:** Repository tree exceeded the indexing cap; results are partial.' : '- **Coverage note:** Full indexed tree analyzed.',
    ''
  ]

  if (audit.diff) {
    lines.push(
      '## Comparison vs. Previous Audit',
      '',
      `- **New:** ${audit.diff.newCount} · **Resolved:** ${audit.diff.resolvedCount} · **Unchanged:** ${audit.diff.unchangedCount} · **Reopened:** ${audit.diff.reopenedCount}`,
      ''
    )
  }

  const confirmed = audit.findings.filter(f => f.classification === 'confirmed')
  const hypothetical = audit.findings.filter(f => f.classification === 'hypothetical')

  const renderGroup = (title: string, items: AuditFindingInput[]) => {
    lines.push(`## ${title} (${items.length})`, '')
    if (!items.length) {
      lines.push('_None reported._', '')
      return
    }
    for (const f of items) {
      lines.push(
        `### [${f.severity.toUpperCase()}] ${f.title}`,
        `- **ID:** \`${f.findingKey}\` · **Category:** \`${f.category}\` · **Confidence:** \`${f.confidence}\``,
        `- **Location:** \`${f.filePath}:${f.startLine}-${f.endLine}\``,
        `- **Evidence:** ${f.evidence}`,
        `- **Impact:** ${f.impact}`,
        f.reproduction ? `- **Reproduction:** ${f.reproduction}` : '',
        `- **Recommended fix:** ${f.recommendedFix}`,
        `- **Verification:** ${f.verificationMethod}`,
        ''
      )
    }
  }

  renderGroup('Confirmed Findings', confirmed)
  renderGroup('Hypothetical / Needs Verification', hypothetical)

  if (audit.excludedPaths.length) {
    lines.push('## Excluded Paths (Sample)', '', ...audit.excludedPaths.slice(0, 30).map(p => `- \`${p}\``), '')
  }

  return lines.filter(Boolean).join('\n')
}
