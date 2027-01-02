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
import {
  compareContracts,
  extractConsumerCallsFromPatches,
  extractImpactTargetsFromPrFiles,
  extractRouteResponseChangesFromPatches,
  extractRoutesFromIndex
} from './contracts'
import {assessReleaseReadiness, formatReleaseReadinessMarkdown} from './release-readiness'

interface LinkedWorkspaceRepo {
  repoFullName: string
  repositoryId: number
  isPrivate: boolean
  installationId: number
  role: 'producer' | 'consumer' | 'shared'
}

export async function loadWorkspaceLinkContext(
  installationId: number,
  repositoryId: number,
  workspaceId?: string
): Promise<{
  currentRoles: Set<'producer' | 'consumer' | 'shared'>
  linked: LinkedWorkspaceRepo[]
}> {
  const params: any[] = [installationId, repositoryId]
  const wsFilter = workspaceId ? `AND wr1.workspace_id = $3::uuid` : ''
  if (workspaceId) params.push(workspaceId)
  const {rows} = await db.query(
    `SELECT DISTINCT wr1.role AS current_role,
            wr2.repo_full_name, wr2.repository_id, wr2.is_private, wr2.installation_id, wr2.role
     FROM public.workspace_repositories wr1
     JOIN public.workspace_repositories wr2 ON wr1.workspace_id = wr2.workspace_id
     WHERE wr1.installation_id = $1 AND wr1.repository_id = $2
       AND wr1.approval_status = 'approved' AND wr2.approval_status = 'approved'
       AND wr2.repository_id <> $2
       ${wsFilter}`,
    params
  )
  const currentRoles = new Set<'producer' | 'consumer' | 'shared'>()
  const byRepoId = new Map<number, LinkedWorkspaceRepo>()
  for (const r of rows) {
    const cr = r.current_role === 'producer' || r.current_role === 'consumer' || r.current_role === 'shared'
      ? r.current_role
      : 'shared'
    currentRoles.add(cr)
    const id = Number(r.repository_id)
    const role = r.role === 'producer' || r.role === 'consumer' || r.role === 'shared' ? r.role : 'shared'
    if (!byRepoId.has(id)) {
      byRepoId.set(id, {
        repoFullName: String(r.repo_full_name),
        repositoryId: id,
        isPrivate: Boolean(r.is_private),
        installationId: Number(r.installation_id),
        role
      })
    }
  }
  return {currentRoles, linked: Array.from(byRepoId.values())}
}

export async function runRoleAwareContractCheck(input: {
  repoFullName: string
  repositoryId: number
  installationId: number
  isPrivate: boolean
  entries: any[]
  prFiles?: Array<{filename: string; patch?: string}>
  workspaceId?: string
  redactPrivate: boolean
}) {
  const {currentRoles, linked} = await loadWorkspaceLinkContext(
    input.installationId,
    input.repositoryId,
    input.workspaceId
  )
  const localRoutes = extractRoutesFromIndex(input.entries)
  const isConsumerOnly = currentRoles.has('consumer') && !currentRoles.has('producer')
  const isSharedOnly = currentRoles.has('shared') && !currentRoles.has('producer') && !currentRoles.has('consumer')

  // Role: consumer -> compare consumer calls against linked producers
  if (isConsumerOnly) {
    const producers = linked.filter(l => l.role === 'producer')
    const producerRoutes: Array<{method: string; path: string; line: number; filePath: string; bodyKeys?: string[]}> = []
    const producerBodyKeys = new Map<string, string[]>()
    const visiblePeers: string[] = []
    let redactedPrivateCount = 0
    let unindexedCount = 0

    const peerIndexes = await Promise.all(
      producers.map(p => getStoredIndexEntries(p.installationId, p.repositoryId))
    )
    for (let i = 0; i < producers.length; i++) {
      const p = producers[i]
      const other = peerIndexes[i]
      if (input.redactPrivate && !input.isPrivate && p.isPrivate) redactedPrivateCount++
      else visiblePeers.push(p.repoFullName)
      if (!other.entries.length) {
        unindexedCount++
        continue
      }
      const pLabel = input.redactPrivate && !input.isPrivate && p.isPrivate ? '[private-repo]' : p.repoFullName
      for (const r of extractRoutesFromIndex(other.entries)) {
        producerRoutes.push({...r, filePath: `${pLabel}:${r.filePath}`})
        if (r.bodyKeys?.length) {
          const normPath = r.path
            .replace(/^\/api(?=\/|$)/, '')
            .replace(/:\w+/g, ':param')
            .replace(/\[[^\]]+\]/g, ':param')
            .replace(/\/+$/, '') || '/'
          const key = `${r.method.toUpperCase()} ${normPath}`
          const merged = new Set([...(producerBodyKeys.get(key) || []), ...r.bodyKeys])
          producerBodyKeys.set(key, Array.from(merged))
        }
      }
    }

    const patchCalls = input.prFiles?.length
      ? extractConsumerCallsFromPatches(input.prFiles, input.repoFullName)
      : []
    const consumerExpectations = patchCalls.length
      ? patchCalls
      : localRoutes.map(r => ({
          method: r.method,
          path: r.path,
          filePath: `${input.repoFullName}:${r.filePath}`,
          line: r.line
        }))

    const report = compareContracts(producerRoutes, consumerExpectations, producerBodyKeys)
    return {
      mode: 'consumer' as const,
      report,
      localRouteCount: localRoutes.length,
      linkedPeerCount: producers.length,
      visiblePeers,
      redactedPrivateCount,
      unindexedCount,
      expectationsChecked: consumerExpectations.length
    }
  }

  // Role: shared with 0 HTTP routes -> never impersonate a producer against consumers
  if (isSharedOnly && localRoutes.length === 0) {
    const visiblePeers = linked
      .filter(l => !(input.redactPrivate && !input.isPrivate && l.isPrivate))
      .map(l => l.repoFullName)
    const redactedPrivateCount = input.redactPrivate && !input.isPrivate
      ? linked.filter(l => l.isPrivate).length
      : 0
    return {
      mode: 'shared-no-routes' as const,
      report: {
        status: 'incomplete' as const,
        mismatches: [],
        matchedRoutes: [],
        generatedTests: [],
        rolloutPlan: ['This shared repository exposes no HTTP routes; link it as a shared library/schema dependency rather than an API producer.']
      },
      localRouteCount: 0,
      linkedPeerCount: linked.length,
      visiblePeers,
      redactedPrivateCount,
      unindexedCount: 0,
      expectationsChecked: 0
    }
  }

  // Role: producer (default) -> compare producer routes against linked consumers
  // Include 'shared' repos ONLY if they actually expose routes/expectations (avoid 0-route noise)
  const candidateConsumers = linked.filter(l => l.role === 'consumer' || l.role === 'shared')
  const consumerExpectations: Array<{method: string; path: string; filePath: string; line: number; declared?: boolean}> = []
  const visiblePeers: string[] = []
  let redactedPrivateCount = 0
  let unindexedCount = 0

  const consumerIndexes = await Promise.all(
    candidateConsumers.map(lr => getStoredIndexEntries(lr.installationId, lr.repositoryId))
  )
  for (let i = 0; i < candidateConsumers.length; i++) {
    const lr = candidateConsumers[i]
    const other = consumerIndexes[i]
    if (input.redactPrivate && !input.isPrivate && lr.isPrivate) redactedPrivateCount++
    else visiblePeers.push(lr.repoFullName)
    if (!other.entries.length) {
      unindexedCount++
      continue
    }
    const consumerRoutes = extractRoutesFromIndex(other.entries)
    if (lr.role === 'shared' && consumerRoutes.length === 0) continue
    const consumerLabel =
      input.redactPrivate && !input.isPrivate && lr.isPrivate ? '[private-repo]' : lr.repoFullName
    for (const r of consumerRoutes) {
      consumerExpectations.push({
        method: r.method,
        path: r.path,
        filePath: `${consumerLabel}:${r.filePath}`,
        line: r.line
      })
    }
  }

  const report = compareContracts(localRoutes, consumerExpectations)
  if (input.prFiles?.length) {
    const shapeChanges = extractRouteResponseChangesFromPatches(input.prFiles, localRoutes)
    if (shapeChanges.length > 0) {
      report.mismatches.push(...shapeChanges)
      report.status = 'breaking'
    }
  }
  return {
    mode: 'producer' as const,
    report,
    localRouteCount: localRoutes.length,
    linkedPeerCount: candidateConsumers.length,
    visiblePeers,
    redactedPrivateCount,
    unindexedCount,
    expectationsChecked: consumerExpectations.length
  }
}

export async function resolvePrHeadContext(context: any, issueNumber: number): Promise<{
  headSha: string | null
  files: Array<{filename: string; patch?: string; status?: string}>
}> {
  const repo = context.repo()
  let headSha: string | null = null
  let files: Array<{filename: string; patch?: string; status?: string}> = []
  try {
    if (context.octokit?.pulls?.get) {
      const {data: pr} = await context.octokit.pulls.get({...repo, pull_number: issueNumber})
      if (typeof pr?.head?.sha === 'string' && pr.head.sha.length >= 7) {
        headSha = pr.head.sha
      }
    }
  } catch {
    headSha = null
  }
  try {
    if (context.octokit?.pulls?.listFiles) {
      const {data} = await context.octokit.pulls.listFiles({...repo, pull_number: issueNumber, per_page: 100})
      if (Array.isArray(data)) {
        files = data.map((f: any) => ({
          filename: String(f.filename || ''),
          patch: typeof f.patch === 'string' ? f.patch : undefined,
          status: typeof f.status === 'string' ? f.status : undefined
        })).filter((f: any) => f.filename)
      }
    }
  } catch {
    files = []
  }
  return {headSha, files}
}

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

    const isPR = Boolean(issue.pull_request)
    const prInfo = isPR ? await resolvePrHeadContext(context, issueNumber) : {headSha: null, files: []}
    const effectiveSha = prInfo.headSha || ctx.commitSha
    const effectiveCtx = effectiveSha !== ctx.commitSha ? {...ctx, commitSha: effectiveSha} : ctx

    if (parsed.command === 'readiness' && parsed.args.includes('--release')) {
      const report = assessReleaseReadiness({
        repoFullName: effectiveCtx.repoFullName,
        commitSha: effectiveCtx.commitSha,
        environment: parsed.args.includes('--prod') ? 'production' : 'staging'
      })
      await db.query(
        `INSERT INTO public.release_readiness_reports(
           github_id, repository_id, repo_full_name, commit_sha, environment, status,
           blockers, follow_ups, manual_checks, missing_evidence, evidence_timestamps
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb)`,
        [
          effectiveCtx.githubId, effectiveCtx.repositoryId, effectiveCtx.repoFullName, effectiveCtx.commitSha, report.environment, report.status,
          JSON.stringify(report.blockers), JSON.stringify(report.followUps), JSON.stringify(report.manualChecks),
          JSON.stringify(report.missingEvidence), JSON.stringify(report.evidenceTimestamps)
        ]
      )
      await reply(formatReleaseReadinessMarkdown(effectiveCtx.repoFullName, effectiveCtx.commitSha, report))
      return
    }

    let stored = await getStoredIndexEntries(effectiveCtx.installationId, effectiveCtx.repositoryId, effectiveCtx.commitSha)
    if (!stored.entries.length) {
      const built = await indexRepository(effectiveCtx, {updateState: !isPR || effectiveSha === ctx.commitSha})
      stored = {commitSha: built.commitSha, entries: built.entries, state: null}
    }

    if (parsed.command === 'impact') {
      const crossRepo = parsed.args.includes('--cross-repo')
      const explicitTargets = parsed.args.filter(a => !a.startsWith('--'))
      const derivedTargets = !explicitTargets.length && prInfo.files.length
        ? extractImpactTargetsFromPrFiles(prInfo.files)
        : []
      const targets = explicitTargets.length ? explicitTargets : derivedTargets
      const linkedRepos: Array<{repoFullName: string; isPrivate: boolean; approved: boolean; entries: any[]}> = []

      if (crossRepo) {
        const {linked} = await loadWorkspaceLinkContext(effectiveCtx.installationId, effectiveCtx.repositoryId)
        const otherIndexes = await Promise.all(
          linked.map(lr => getStoredIndexEntries(lr.installationId, lr.repositoryId))
        )
        linked.forEach((lr, idx) => {
          linkedRepos.push({
            repoFullName: lr.repoFullName,
            isPrivate: lr.isPrivate,
            approved: true,
            entries: otherIndexes[idx].entries
          })
        })
      }

      if (!targets.length) {
        await reply(
          isPR
            ? `> **Commit:** \`${effectiveCtx.commitSha.slice(0, 8)}\`\n\nNo route, symbol, or database table targets could be extracted from this PR diff. Specify targets explicitly with \`!prix impact${crossRepo ? ' --cross-repo' : ''} <target>\`.`
            : `Specify one or more targets to analyze — for example: \`!prix impact${crossRepo ? ' --cross-repo' : ''} <route-or-symbol>\`.`
        )
        return
      }

      const report = analyzeImpact({
        sourceRepo: effectiveCtx.repoFullName,
        sourceIsPrivate: effectiveCtx.isPrivate,
        changedTargets: targets,
        localEntries: stored.entries,
        linkedRepos
      })
      const header = `> **Commit:** \`${effectiveCtx.commitSha.slice(0, 8)}\`${derivedTargets.length ? ' · _Targets extracted from PR diff_' : ''}\n\n`
      await reply(header + formatImpactForPrComment(report, effectiveCtx.isPrivate))
      return
    }

    if (parsed.command === 'contracts') {
      const outcome = await runRoleAwareContractCheck({
        repoFullName: effectiveCtx.repoFullName,
        repositoryId: effectiveCtx.repositoryId,
        installationId: effectiveCtx.installationId,
        isPrivate: effectiveCtx.isPrivate,
        entries: stored.entries,
        prFiles: prInfo.files,
        redactPrivate: true
      })
      const {report} = outcome
      const roleLabel =
        outcome.mode === 'consumer'
          ? 'Consumer expectations'
          : outcome.mode === 'shared-no-routes'
            ? 'Shared module (0 HTTP routes)'
            : 'Producer routes indexed'
      const peerLabel = outcome.mode === 'consumer' ? 'Linked producers' : 'Linked consumers'
      const lines = [
        `## PRIX Contract Check · \`${effectiveCtx.repoFullName}\` (\`${effectiveCtx.commitSha.slice(0, 8)}\`)`,
        `**Role:** \`${outcome.mode}\` · **Status:** \`${report.status}\` · **${roleLabel}:** ${outcome.mode === 'consumer' ? outcome.expectationsChecked : outcome.localRouteCount} · **${peerLabel}:** ${outcome.linkedPeerCount}`,
        ''
      ]
      if (outcome.mode === 'shared-no-routes') {
        lines.push('This repository is configured as **shared** and exposes **0 HTTP routes**, so it is not evaluated as an API producer.')
        if (outcome.visiblePeers.length > 0) {
          lines.push(`**Linked repositories:** ${outcome.visiblePeers.map(r => `\`${r}\``).join(', ')}`)
        }
      } else if (outcome.linkedPeerCount === 0) {
        lines.push(
          outcome.mode === 'consumer'
            ? 'Connect a **producer** repository in **Dashboard → Connected Apps** to verify consumer calls.'
            : 'Connect a consumer repository in **Dashboard → Connected Apps** to compare expectations and generate contract tests.'
        )
      } else {
        if (outcome.visiblePeers.length > 0) {
          lines.push(`**${outcome.mode === 'consumer' ? 'Producers' : 'Consumers'} checked:** ${outcome.visiblePeers.map(r => `\`${r}\``).join(', ')}`)
        }
        if (outcome.redactedPrivateCount > 0) {
          lines.push(
            `> **Privacy notice:** ${outcome.redactedPrivateCount} linked private repository(ies) omitted from public PR output. View full details in **Dashboard → Connected Apps**.`
          )
        }
        if (outcome.unindexedCount > 0) {
          lines.push(
            `_${outcome.unindexedCount} linked repository(ies) have no stored index yet — run an index or PR command on them to compare routes._`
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
        } else if (outcome.expectationsChecked === 0) {
          lines.push(
            '',
            outcome.mode === 'consumer'
              ? 'No outbound HTTP calls detected in this PR diff or indexed routes to compare against linked producers.'
              : 'No consumer HTTP routes indexed yet to compare against producer routes. Run contract analysis in **Dashboard → Connected Apps** for full details.'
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
