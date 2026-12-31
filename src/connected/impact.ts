/**
 * Cross-Repository & Single-Repository Impact Analysis (Phase 4.2 / Roadmap §3.5)
 *
 * Traces changed symbols, API routes, and database tables across explicitly approved
 * workspace relationships. Prevents leaking private repository names, paths, or
 * details into public pull request comments.
 */

import type {IndexedFileEntry} from '../intelligence/indexer'

export interface ImpactNode {
  repoFullName: string
  isPrivate: boolean
  filePath: string
  reason: string
  confidence: 'high' | 'medium' | 'low'
}

export interface ImpactReport {
  changedTargets: string[]
  affectedLocal: ImpactNode[]
  affectedCrossRepo: ImpactNode[]
  redactedPrivateCount: number
}

export function analyzeImpact(input: {
  sourceRepo: string
  sourceIsPrivate: boolean
  changedTargets: string[]
  localEntries: IndexedFileEntry[]
  linkedRepos?: Array<{
    repoFullName: string
    isPrivate: boolean
    approved: boolean
    entries: IndexedFileEntry[]
  }>
}): ImpactReport {
  const tokens = Array.from(
    new Set(
      input.changedTargets
        .map(t => t.toLowerCase().trim())
        .filter(t => t.length >= 2)
    )
  )

  const matchEntries = (repoFullName: string, isPrivate: boolean, entries: IndexedFileEntry[]): ImpactNode[] => {
    const hits: ImpactNode[] = []
    for (const e of entries) {
      const matchedReasons: string[] = []
      let bestConfidence: ImpactNode['confidence'] = 'medium'
      for (const tok of tokens) {
        const hitRoutes = e.routes.filter(r => r.path.toLowerCase().includes(tok))
        if (hitRoutes.length > 0) {
          bestConfidence = 'high'
          for (const hr of hitRoutes) {
            const label = `Route ${hr.method} ${hr.path} matches "${tok}"`
            if (!matchedReasons.includes(label)) matchedReasons.push(label)
          }
          continue
        }
        const hitDb = e.dbRefs.find(d => d.table.toLowerCase().includes(tok))
        if (hitDb) {
          bestConfidence = 'high'
          const label = `DB reference to table "${hitDb.table}"`
          if (!matchedReasons.includes(label)) matchedReasons.push(label)
          continue
        }
        if (e.imports.some(i => i.toLowerCase().includes(tok))) {
          const label = `Imports module matching "${tok}"`
          if (!matchedReasons.includes(label)) matchedReasons.push(label)
          continue
        }
        if (e.calls.some(c => c.toLowerCase() === tok)) {
          const label = `Calls symbol "${tok}"`
          if (!matchedReasons.includes(label)) matchedReasons.push(label)
        }
      }
      if (matchedReasons.length > 0) {
        hits.push({
          repoFullName,
          isPrivate,
          filePath: e.filePath,
          reason: matchedReasons.slice(0, 6).join('; '),
          confidence: bestConfidence
        })
      }
    }
    return hits.slice(0, 30)
  }

  const affectedLocal = matchEntries(input.sourceRepo, input.sourceIsPrivate, input.localEntries)
  const affectedCrossRepo: ImpactNode[] = []
  for (const linked of input.linkedRepos ?? []) {
    // Strictly require explicit approval before traversing any linked repository
    if (!linked.approved) continue
    affectedCrossRepo.push(...matchEntries(linked.repoFullName, linked.isPrivate, linked.entries))
  }

  const redactedPrivateCount = !input.sourceIsPrivate
    ? affectedCrossRepo.filter(n => n.isPrivate).length
    : 0

  return {
    changedTargets: tokens,
    affectedLocal,
    affectedCrossRepo,
    redactedPrivateCount
  }
}

/**
 * Formats an impact report safely for a GitHub PR comment.
 * NEVER discloses private repository names, paths, or symbols in a public PR.
 */
export function formatImpactForPrComment(report: ImpactReport, targetPrIsPrivate: boolean): string {
  const lines = [
    '## PRIX Impact Analysis',
    '',
    `**Targets inspected:** ${report.changedTargets.map(t => `\`${t}\``).join(', ') || '_None_'}`,
    '',
    `### Within This Repository (${report.affectedLocal.length})`,
    ...(report.affectedLocal.length
      ? report.affectedLocal.slice(0, 15).map(n => `- \`${n.filePath}\` (${n.confidence}) — ${n.reason}`)
      : ['_No direct internal matches detected._'])
  ]

  const visibleCross = targetPrIsPrivate
    ? report.affectedCrossRepo
    : report.affectedCrossRepo.filter(n => !n.isPrivate)

  if (visibleCross.length > 0) {
    lines.push(
      '',
      `### Linked Workspace Consumers (${visibleCross.length})`,
      ...visibleCross.slice(0, 15).map(n => `- \`${n.repoFullName}\` · \`${n.filePath}\` (${n.confidence}) — ${n.reason}`)
    )
  }

  if (report.redactedPrivateCount > 0) {
    lines.push(
      '',
      `> **Privacy notice:** ${report.redactedPrivateCount} additional affected location(s) exist in authorized private workspace repositories. View the full details privately in **Dashboard → Connected Apps**.`
    )
  }

  return lines.join('\n')
}
