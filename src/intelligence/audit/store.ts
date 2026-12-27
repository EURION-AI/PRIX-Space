import {db} from '../../supabase'
import type {AuthorizedRepoContext} from '../auth'
import {indexRepository} from '../indexer'
import {getApprovedMemoriesForRepo, recordMemoryInfluence} from '../memory'
import {analyzeIndexedEntries} from './checks'
import {compareAuditFindings} from './diff'
import {renderAuditMarkdown} from './report'
import type {AuditScope, FindingStatus} from './types'

export async function runRepositoryAudit(
  ctx: AuthorizedRepoContext,
  options: {
    scope: AuditScope
    actorId: number
    actorLogin: string
    requestId?: number
    costBudgetUsd?: number
    forceFullIndex?: boolean
  }
) {
  const costBudget = Math.max(0, Math.min(options.costBudgetUsd ?? 0.25, 2.0))

  // Deduplicate webhook request IDs
  if (options.requestId) {
    const existing = await db.query(`SELECT id FROM public.repo_audits WHERE request_id = $1`, [options.requestId])
    if (existing.rows.length) {
      return {duplicate: true, auditId: existing.rows[0].id as string}
    }
  }

  const prevRes = await db.query(
    `SELECT id FROM public.repo_audits
     WHERE installation_id = $1 AND repository_id = $2 AND status IN ('completed','partial')
     ORDER BY created_at DESC LIMIT 1`,
    [ctx.installationId, ctx.repositoryId]
  )
  const previousAuditId: string | null = prevRes.rows[0]?.id ?? null

  const insertRes = await db.query(
    `INSERT INTO public.repo_audits(
       github_id, installation_id, repository_id, repo_full_name, commit_sha,
       scope, status, progress_step, actor_id, actor_login, request_id,
       cost_budget_usd, previous_audit_id
     ) VALUES ($1,$2,$3,$4,$5,$6,'running','indexing',$7,$8,$9,$10,$11)
     RETURNING id`,
    [
      ctx.githubId,
      ctx.installationId,
      ctx.repositoryId,
      ctx.repoFullName,
      ctx.commitSha,
      options.scope,
      options.actorId,
      options.actorLogin,
      options.requestId ?? null,
      costBudget,
      previousAuditId
    ]
  )
  const auditId: string = insertRes.rows[0].id

  try {
    const idx = await indexRepository(ctx, {forceFull: options.forceFullIndex})

    // Check cancellation before analyzing
    const check = await db.query(`SELECT status FROM public.repo_audits WHERE id = $1`, [auditId])
    if (check.rows[0]?.status === 'cancelled') {
      return {cancelled: true, auditId}
    }

    await db.query(
      `UPDATE public.repo_audits SET progress_step = 'analyzing', updated_at = now() WHERE id = $1`,
      [auditId]
    )

    const memories = await getApprovedMemoriesForRepo(ctx.installationId, ctx.repositoryId)
    const rawFindings = analyzeIndexedEntries(idx.entries, options.scope, memories)

    // Carry forward active suppressions/false-positives/accepted-risk from prior audits
    const priorStatuses = new Map<string, {status: FindingStatus; reason: string | null; until: string | null}>()
    const priorOpenKeys = new Set<string>()
    const priorResolvedKeys = new Set<string>()
    if (previousAuditId) {
      const priorRows = await db.query(
        `SELECT finding_key, status, suppression_reason, suppressed_until
         FROM public.repo_audit_findings
         WHERE audit_id = $1`,
        [previousAuditId]
      )
      for (const r of priorRows.rows) {
        if (r.status === 'open') priorOpenKeys.add(r.finding_key)
        else if (r.status === 'resolved') priorResolvedKeys.add(r.finding_key)
        else {
          const notExpired = !r.suppressed_until || new Date(r.suppressed_until).getTime() > Date.now()
          if (notExpired) {
            priorStatuses.set(r.finding_key, {
              status: r.status,
              reason: r.suppression_reason ?? null,
              until: r.suppressed_until ?? null
            })
          }
        }
      }
    }

    const diff = compareAuditFindings(
      rawFindings.map(f => f.findingKey),
      priorOpenKeys,
      priorResolvedKeys
    )

    const influencedMemoryIds = new Set<string>()
    for (const f of rawFindings) {
      const carried = priorStatuses.get(f.findingKey)
      const status: FindingStatus = carried ? carried.status : 'open'
      for (const mid of f.influencedByMemoryIds ?? []) influencedMemoryIds.add(mid)
      await db.query(
        `INSERT INTO public.repo_audit_findings(
           audit_id, github_id, installation_id, repository_id, repo_full_name, commit_sha,
           finding_key, severity, confidence, category, classification, file_path,
           start_line, end_line, title, evidence, impact, reproduction, recommended_fix,
           verification_method, status, suppression_reason, suppressed_until, influenced_by_memory_ids
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb)
         ON CONFLICT (audit_id, finding_key) DO NOTHING`,
        [
          auditId,
          ctx.githubId,
          ctx.installationId,
          ctx.repositoryId,
          ctx.repoFullName,
          ctx.commitSha,
          f.findingKey,
          f.severity,
          f.confidence,
          f.category,
          f.classification,
          f.filePath,
          f.startLine,
          f.endLine,
          f.title,
          f.evidence,
          f.impact,
          f.reproduction ?? null,
          f.recommendedFix,
          f.verificationMethod,
          status,
          carried?.reason ?? null,
          carried?.until ?? null,
          JSON.stringify(f.influencedByMemoryIds ?? [])
        ]
      )
    }

    if (influencedMemoryIds.size > 0) {
      await recordMemoryInfluence(Array.from(influencedMemoryIds))
    }

    const counts = {critical: 0, high: 0, medium: 0, low: 0, info: 0, confirmed: 0, hypothetical: 0}
    for (const f of rawFindings) {
      counts[f.severity]++
      counts[f.classification]++
    }

    const reportMd = renderAuditMarkdown({
      repoFullName: ctx.repoFullName,
      commitSha: ctx.commitSha,
      scope: options.scope,
      findings: rawFindings,
      diff,
      excludedPaths: idx.excludedPaths,
      truncated: idx.truncated
    })

    const finalStatus = idx.truncated ? 'partial' : 'completed'
    await db.query(
      `UPDATE public.repo_audits
       SET status = $2,
           progress_step = 'finished',
           findings_count = $3,
           summary = $4::jsonb,
           diff_summary = $5::jsonb,
           report_md = $6,
           excluded_paths = $7::jsonb,
           completed_at = now(),
           updated_at = now()
       WHERE id = $1 AND status = 'running'`,
      [
        auditId,
        finalStatus,
        rawFindings.length,
        JSON.stringify({
          ...counts,
          indexedFiles: idx.entries.length,
          reusedBlobs: idx.reusedCount,
          newlyIndexed: idx.indexedCount,
          truncated: idx.truncated
        }),
        JSON.stringify(diff),
        reportMd,
        JSON.stringify(idx.excludedPaths.slice(0, 50))
      ]
    )

    return {
      duplicate: false,
      cancelled: false,
      auditId,
      status: finalStatus,
      findingsCount: rawFindings.length,
      summary: counts,
      diff,
      reportMd
    }
  } catch (err: any) {
    await db.query(
      `UPDATE public.repo_audits
       SET status = 'failed', progress_step = 'failed', error_message = $2, updated_at = now()
       WHERE id = $1 AND status = 'running'`,
      [auditId, 'Audit failed while analyzing repository.']
    )
    throw err
  }
}

export async function updateFindingStatus(input: {
  id: string
  installationId: number
  repositoryId: number
  status: FindingStatus
  reason?: string
  until?: string | null
}) {
  if (input.status !== 'open' && (!input.reason || input.reason.trim().length < 3)) {
    throw new Error('A reason of at least 3 characters is required.')
  }
  const until = input.until ? new Date(input.until) : null
  if (until && (!Number.isFinite(until.getTime()) || until.getTime() <= Date.now())) {
    throw new Error('Expiry date must be in the future.')
  }
  const {rows} = await db.query(
    `UPDATE public.repo_audit_findings
     SET status = $4,
         suppression_reason = $5,
         suppressed_until = $6,
         updated_at = now()
     WHERE id = $1 AND installation_id = $2 AND repository_id = $3
     RETURNING *`,
    [
      input.id,
      input.installationId,
      input.repositoryId,
      input.status,
      input.reason?.trim().slice(0, 300) ?? null,
      until ? until.toISOString() : null
    ]
  )
  return rows[0] ?? null
}

export async function createIssueForFinding(
  ctx: AuthorizedRepoContext,
  findingId: string
): Promise<{issueNumber: number; issueUrl: string; reused: boolean}> {
  const {rows} = await db.query(
    `SELECT * FROM public.repo_audit_findings
     WHERE id = $1 AND installation_id = $2 AND repository_id = $3`,
    [findingId, ctx.installationId, ctx.repositoryId]
  )
  const f = rows[0]
  if (!f) throw new Error('Finding not found.')
  if (f.github_issue_url && f.github_issue_number) {
    return {issueNumber: Number(f.github_issue_number), issueUrl: f.github_issue_url, reused: true}
  }

  // Also deduplicate across historical audits by finding_key
  const existing = await db.query(
    `SELECT github_issue_number, github_issue_url FROM public.repo_audit_findings
     WHERE installation_id = $1 AND repository_id = $2 AND finding_key = $3
       AND github_issue_url IS NOT NULL
     LIMIT 1`,
    [ctx.installationId, ctx.repositoryId, f.finding_key]
  )
  if (existing.rows.length) {
    return {
      issueNumber: Number(existing.rows[0].github_issue_number),
      issueUrl: existing.rows[0].github_issue_url,
      reused: true
    }
  }

  const body = [
    `<!-- prix-audit-finding:${f.finding_key} -->`,
    `**Severity:** \`${f.severity}\` · **Confidence:** \`${f.confidence}\` · **Classification:** \`${f.classification}\``,
    `**Commit:** \`${String(f.commit_sha).slice(0, 12)}\` · **Location:** \`${f.file_path}:${f.start_line}-${f.end_line}\``,
    '',
    '### Evidence',
    f.evidence,
    '',
    '### Impact',
    f.impact,
    '',
    '### Recommended Fix',
    f.recommended_fix,
    '',
    '### Verification Method',
    f.verification_method
  ].join('\n')

  const {data: issue} = await ctx.api.issues.create({
    owner: ctx.owner,
    repo: ctx.repo,
    title: `[PRIX Audit] ${f.title}`.slice(0, 240),
    body
  })

  await db.query(
    `UPDATE public.repo_audit_findings
     SET github_issue_number = $4, github_issue_url = $5, updated_at = now()
     WHERE installation_id = $1 AND repository_id = $2 AND finding_key = $3`,
    [ctx.installationId, ctx.repositoryId, f.finding_key, issue.number, issue.html_url]
  )

  return {issueNumber: issue.number, issueUrl: issue.html_url, reused: false}
}

export async function upsertAuditSchedule(input: {
  githubId: number
  installationId: number
  repositoryId: number
  repoFullName: string
  frequency: 'daily' | 'weekly' | 'biweekly' | 'paused'
  scope: AuditScope
  maxCostUsd: number
  enabled: boolean
}) {
  const intervalDays =
    input.frequency === 'daily' ? 1 : input.frequency === 'biweekly' ? 14 : 7
  const nextRunAt =
    input.enabled && input.frequency !== 'paused'
      ? new Date(Date.now() + intervalDays * 86_400_000).toISOString()
      : null

  const {rows} = await db.query(
    `INSERT INTO public.repo_audit_schedules(
       github_id, installation_id, repository_id, repo_full_name,
       frequency, scope, max_cost_usd, enabled, next_run_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
     ON CONFLICT (installation_id, repository_id)
     DO UPDATE SET
       frequency = EXCLUDED.frequency,
       scope = EXCLUDED.scope,
       max_cost_usd = EXCLUDED.max_cost_usd,
       enabled = EXCLUDED.enabled,
       next_run_at = EXCLUDED.next_run_at,
       updated_at = now()
     RETURNING *`,
    [
      input.githubId,
      input.installationId,
      input.repositoryId,
      input.repoFullName,
      input.frequency,
      input.scope,
      Math.max(0, Math.min(input.maxCostUsd, 2.0)),
      input.enabled && input.frequency !== 'paused',
      nextRunAt
    ]
  )
  return rows[0]
}
