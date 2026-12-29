/**
 * Phase 4 GitHub Commands:
 *   - !prix impact [--cross-repo]
 *   - !prix contracts
 *   - !prix readiness --release
 */

import type {ParsedCommand} from '../command-parser'
import {db} from '../supabase'
import {authorizeUserRepo, IntelligenceAuthError, verifyCollaboratorWriteAccess} from '../intelligence/auth'
import {getStoredIndexEntries, indexRepository} from '../intelligence/indexer'
import {analyzeImpact, formatImpactForPrComment} from './impact'
import {compareContracts, extractRoutesFromIndex} from './contracts'
import {assessReleaseReadiness, formatReleaseReadinessMarkdown} from './release-readiness'

export async function handleConnectedCommand(context: any, parsed: ParsedCommand): Promise<void> {
  const {repository, issue, comment} = context.payload
  const repo = context.repo()
  const issueNumber: number = issue.number
  const reply = (body: string) =>
    context.octokit.issues.createComment({...repo, issue_number: issueNumber, body})

  try {
    const ctx = await authorizeUserRepo(
      Number(repository.owner?.id || 0),
      repository.full_name,
      Number(repository.id),
      'cross_repo'
    )
    const hasWrite = await verifyCollaboratorWriteAccess(
      ctx.api,
      ctx.owner,
      ctx.repo,
      comment.user?.login || '',
      Number(comment.user?.id || 0)
    )
    if (!hasWrite) {
      await reply('Write, maintain, or admin permission is required for connected workspace commands.')
      return
    }

    if (parsed.command === 'readiness' && parsed.args.includes('--release')) {
      const report = assessReleaseReadiness({
        repoFullName: ctx.repoFullName,
        commitSha: ctx.commitSha,
        environment: parsed.args.includes('--prod') ? 'production' : 'staging'
      })
      await db.query(
        `INSERT INTO public.release_readiness_reports(
           github_id, repository_id, repo_full_name, commit_sha, environment, status,
           blockers, follow_ups, manual_checks, missing_evidence, evidence_timestamps
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb)`,
        [
          ctx.githubId, ctx.repositoryId, ctx.repoFullName, ctx.commitSha, report.environment, report.status,
          JSON.stringify(report.blockers), JSON.stringify(report.followUps), JSON.stringify(report.manualChecks),
          JSON.stringify(report.missingEvidence), JSON.stringify(report.evidenceTimestamps)
        ]
      )
      await reply(formatReleaseReadinessMarkdown(ctx.repoFullName, ctx.commitSha, report))
      return
    }

    let stored = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId, ctx.commitSha)
    if (!stored.entries.length) {
      const built = await indexRepository(ctx)
      stored = {commitSha: built.commitSha, entries: built.entries, state: null}
    }

    if (parsed.command === 'impact') {
      const crossRepo = parsed.args.includes('--cross-repo')
      const targets = parsed.args.filter(a => !a.startsWith('--'))
      const linkedRepos: Array<{repoFullName: string; isPrivate: boolean; approved: boolean; entries: any[]}> = []

      if (crossRepo) {
        const wsRows = (
          await db.query(
            `SELECT DISTINCT wr2.repo_full_name, wr2.repository_id, wr2.is_private, wr2.installation_id
             FROM public.workspace_repositories wr1
             JOIN public.workspace_repositories wr2 ON wr1.workspace_id = wr2.workspace_id
             WHERE wr1.installation_id = $1 AND wr1.repository_id = $2
               AND wr1.approval_status = 'approved' AND wr2.approval_status = 'approved'
               AND wr2.repository_id <> $2`,
            [ctx.installationId, ctx.repositoryId]
          )
        ).rows
        for (const lr of wsRows) {
          const other = await getStoredIndexEntries(Number(lr.installation_id), Number(lr.repository_id))
          linkedRepos.push({
            repoFullName: lr.repo_full_name,
            isPrivate: Boolean(lr.is_private),
            approved: true,
            entries: other.entries
          })
        }
      }

      const report = analyzeImpact({
        sourceRepo: ctx.repoFullName,
        sourceIsPrivate: ctx.isPrivate,
        changedTargets: targets.length ? targets : ['api', 'auth', 'billing'],
        localEntries: stored.entries,
        linkedRepos
      })
      await reply(formatImpactForPrComment(report, ctx.isPrivate))
      return
    }

    if (parsed.command === 'contracts') {
      const producerRoutes = extractRoutesFromIndex(stored.entries)
      const wsRows = (
        await db.query(
          `SELECT DISTINCT wr2.repo_full_name, wr2.repository_id, wr2.is_private, wr2.installation_id, wr2.role
           FROM public.workspace_repositories wr1
           JOIN public.workspace_repositories wr2 ON wr1.workspace_id = wr2.workspace_id
           WHERE wr1.installation_id = $1 AND wr1.repository_id = $2
             AND wr1.approval_status = 'approved' AND wr2.approval_status = 'approved'
             AND wr2.repository_id <> $2`,
          [ctx.installationId, ctx.repositoryId]
        )
      ).rows
      const consumerRows = wsRows.filter(
        (lr: any) => !lr.role || lr.role === 'consumer' || lr.role === 'shared'
      )
      const consumerExpectations: Array<{
        method: string
        path: string
        filePath: string
        line: number
        declared?: boolean
      }> = []
      const visibleConsumers: string[] = []
      let redactedPrivateConsumers = 0
      let unindexedConsumers = 0

      for (const lr of consumerRows) {
        const isPriv = Boolean(lr.is_private)
        if (!ctx.isPrivate && isPriv) {
          redactedPrivateConsumers++
        } else {
          visibleConsumers.push(lr.repo_full_name)
        }
        const other = await getStoredIndexEntries(
          Number(lr.installation_id),
          Number(lr.repository_id)
        )
        if (!other.entries.length) {
          unindexedConsumers++
          continue
        }
        const consumerLabel =
          !ctx.isPrivate && isPriv ? '[private-repo]' : lr.repo_full_name
        for (const r of extractRoutesFromIndex(other.entries)) {
          consumerExpectations.push({
            method: r.method,
            path: r.path,
            filePath: `${consumerLabel}:${r.filePath}`,
            line: r.line
          })
        }
      }

      const report = compareContracts(producerRoutes, consumerExpectations)
      const lines = [
        `## PRIX Contract Check · \`${ctx.repoFullName}\``,
        `**Status:** \`${report.status}\` · **Producer routes indexed:** ${producerRoutes.length} · **Linked consumers:** ${consumerRows.length}`,
        ''
      ]
      if (consumerRows.length === 0) {
        lines.push(
          'Connect a consumer repository in **Dashboard → Connected Apps** to compare expectations and generate contract tests.'
        )
      } else {
        if (visibleConsumers.length > 0) {
          lines.push(`**Consumers checked:** ${visibleConsumers.map(r => `\`${r}\``).join(', ')}`)
        }
        if (redactedPrivateConsumers > 0) {
          lines.push(
            `> **Privacy notice:** ${redactedPrivateConsumers} linked private repository(ies) omitted from public PR output. View full details in **Dashboard → Connected Apps**.`
          )
        }
        if (unindexedConsumers > 0) {
          lines.push(
            `_${unindexedConsumers} linked consumer repository(ies) have no stored index yet — run an index or PR command on them to compare routes._`
          )
        }
        if (report.matchedRoutes.length > 0) {
          lines.push('', `### Matched Routes (${report.matchedRoutes.length})`)
          for (const m of report.matchedRoutes.slice(0, 10)) {
            lines.push(`- \`${m.method} ${m.path}\` — ${m.producer} ↔ ${m.consumer}`)
          }
        }
        if (report.mismatches.length > 0) {
          lines.push('', `### Mismatches (${report.mismatches.length})`)
          for (const mm of report.mismatches.slice(0, 10)) {
            lines.push(`- **${mm.severity.toUpperCase()}** \`${mm.method} ${mm.route}\` — ${mm.detail}`)
          }
        } else if (consumerExpectations.length === 0) {
          lines.push(
            '',
            'No consumer HTTP routes indexed yet to compare against producer routes. Run contract analysis in **Dashboard → Connected Apps** for full details.'
          )
        }
      }
      await reply(lines.join('\n'))
    }
  } catch (err: any) {
    if (err instanceof IntelligenceAuthError) {
      await reply(err.message).catch(() => {})
      return
    }
    await reply('PRIX could not complete this connected workspace command.').catch(() => {})
  }
}
