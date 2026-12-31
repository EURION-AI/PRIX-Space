/**
 * Phase 5 Autonomous Development Express API Routes
 */

import {z} from 'zod'
import {db} from '../supabase'
import {getSessionFromRequest} from '../auth/session'
import {authorizeUserRepo, IntelligenceAuthError} from '../intelligence/auth'
import {getStoredIndexEntries} from '../intelligence/indexer'
import {approveAutonomousRun, createAutonomousRun, getAutonomousDefaults, traceFeatureCompleteness} from './workflows'

export function registerAutonomousRoutes(router: any): void {
  router.post('/autonomous/runs', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action, repo, repositoryId} = req.body || {}
    try {
      const feature =
        action === 'completeness'
          ? 'feature_completeness'
          : req.body?.kind === 'implement'
            ? 'issue_implement'
            : action === 'list'
              ? undefined
              : 'autonomous_heal'
      const ctx = await authorizeUserRepo(session.githubId, repo, Number(repositoryId), feature)

      if (action === 'list') {
        const runs = (
          await db.query(
            `SELECT id, kind, status, target_ref, base_sha, plan_hash, plan_json, max_iterations,
                    iterations_used, max_files, max_cost_usd, cost_used_usd, pr_url, created_at, updated_at
             FROM public.autonomous_runs
             WHERE installation_id = $1 AND repository_id = $2
             ORDER BY created_at DESC LIMIT 25`,
            [ctx.installationId, ctx.repositoryId]
          )
        ).rows
        return res.json({runs, commitSha: ctx.commitSha})
      }

      if (action === 'completeness') {
        const stored = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId)
        const result = traceFeatureCompleteness(String(req.body.requirement || ''), stored.entries)
        return res.json({result})
      }

      if (action === 'plan') {
        const kind = req.body.kind === 'implement' ? 'implement' : 'heal'
        const defaults = getAutonomousDefaults(kind)
        const created = await createAutonomousRun({
          githubId: session.githubId,
          installationId: ctx.installationId,
          repositoryId: ctx.repositoryId,
          repoFullName: ctx.repoFullName,
          plan: {
            kind,
            baseSha: ctx.commitSha,
            targetRef: String(req.body.targetRef || 'manual').slice(0, 120),
            summary: String(req.body.summary || 'Bounded autonomous change plan').slice(0, 300),
            acceptanceCriteria: Array.isArray(req.body.acceptanceCriteria)
              ? req.body.acceptanceCriteria.filter((s: unknown) => typeof s === 'string' && s.trim()).map((s: string) => s.trim().slice(0, 200)).slice(0, 10)
              : [],
            affectedFiles: Array.isArray(req.body.affectedFiles)
              ? req.body.affectedFiles.filter((s: unknown) => typeof s === 'string' && s.trim()).map((s: string) => s.trim().slice(0, 200)).slice(0, 10)
              : [],
            estimatedCostUsd: Number(req.body.maxCostUsd ?? defaults.estimatedCostUsd),
            maxIterations: Number(req.body.maxIterations ?? defaults.maxIterations),
            maxFiles: Number(req.body.maxFiles ?? defaults.maxFiles),
            maxPatchBytes: defaults.maxPatchBytes,
            verificationSteps: ['Regression test', 'Isolated build & test', 'Draft PR review']
          }
        })
        return res.json(created)
      }

      if (action === 'approve') {
        const runId = String(req.body.runId || '')
        const planHash = String(req.body.planHash || '')
        if (!z.uuid().safeParse(runId).success) return res.status(400).json({error: 'Invalid run ID.'})
        if (!/^[a-f0-9]{64}$/i.test(planHash)) return res.status(400).json({error: 'Invalid plan hash.'})
        const updated = await approveAutonomousRun({
          runId,
          installationId: ctx.installationId,
          repositoryId: ctx.repositoryId,
          expectedPlanHash: planHash,
          expectedBaseSha: ctx.commitSha,
          actorId: session.githubId,
          actorLogin: session.username
        })
        return res.json({run: updated})
      }

      if (action === 'cancel') {
        const runId = String(req.body.runId || '')
        if (!z.uuid().safeParse(runId).success) return res.status(400).json({error: 'Invalid run ID.'})
        const updated = await db.query(
          `UPDATE public.autonomous_runs SET status = 'cancelled', updated_at = now()
           WHERE id = $1 AND installation_id = $2 AND repository_id = $3 AND status IN ('planned','awaiting_approval','running')
           RETURNING id, status`,
          [runId, ctx.installationId, ctx.repositoryId]
        )
        if (!updated.rows.length) return res.status(409).json({error: 'Run cannot be cancelled.'})
        return res.json(updated.rows[0])
      }

      return res.status(400).json({error: 'Invalid autonomous action.'})
    } catch (err: any) {
      if (err instanceof IntelligenceAuthError) return res.status(err.status).json({error: err.message})
      const msg = typeof err?.message === 'string' ? err.message : ''
      if (
        msg === 'Autonomous run not found.' ||
        msg.startsWith('Run is in state') ||
        msg.startsWith('Base revision changed') ||
        msg.startsWith('Plan scope changed')
      ) {
        return res.status(409).json({error: msg})
      }
      return res.status(500).json({error: 'Autonomous workflow error. Please retry.'})
    }
  })
}
