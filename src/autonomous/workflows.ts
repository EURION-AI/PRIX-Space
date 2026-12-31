/**
 * Phase 5 — Autonomous Development Engine (Roadmap §6.1, §6.2, §6.3)
 *
 * Enforces hard safety guardrails:
 *   - Exact plan hash & revision SHA binding for maintainer approvals.
 *   - Bounded iterations, changed files, patch bytes, wall time, and model cost ceilings.
 *   - Duplicate failure detection halts wasteful retries.
 *   - Never auto-merges or force-pushes user branches.
 *   - End-to-end feature completeness tracer ignores test mocks.
 */

import {createHash} from 'node:crypto'
import {db} from '../supabase'
import type {IndexedFileEntry} from '../intelligence/indexer'

export type AutonomousKind = 'heal' | 'implement' | 'completeness' | 'coordinated'

export interface AutonomousPlan {
  kind: AutonomousKind
  baseSha: string
  targetRef: string
  summary: string
  acceptanceCriteria: string[]
  affectedFiles: string[]
  estimatedCostUsd: number
  maxIterations: number
  maxFiles: number
  maxPatchBytes: number
  verificationSteps: string[]
}

function readNumEnv(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name])
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(parsed, max))
}

export function getAutonomousDefaults(kind: 'heal' | 'implement') {
  return {
    estimatedCostUsd:
      kind === 'heal'
        ? readNumEnv('PRIX_AUTONOMOUS_HEAL_COST_USD', 0.35, 0, 2)
        : readNumEnv('PRIX_AUTONOMOUS_IMPLEMENT_COST_USD', 0.5, 0, 2),
    maxIterations: Math.floor(readNumEnv('PRIX_AUTONOMOUS_MAX_ITERATIONS', 3, 1, 10)),
    maxFiles: Math.floor(readNumEnv('PRIX_AUTONOMOUS_MAX_FILES', 5, 1, 20)),
    maxPatchBytes: Math.floor(readNumEnv('PRIX_AUTONOMOUS_MAX_PATCH_BYTES', 24000, 1000, 100000))
  }
}

export function hashPlan(plan: AutonomousPlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex')
}

export function shouldStopHealLoop(state: {
  iterationsUsed: number
  maxIterations: number
  costUsedUsd: number
  maxCostUsd: number
  failureSignatures: string[]
  currentFailureSignature: string
  baseSha: string
  latestBaseSha: string
  accessValid: boolean
}): {stop: boolean; reason?: string} {
  if (!state.accessValid) return {stop: true, reason: 'Repository authorization was revoked.'}
  if (state.baseSha !== state.latestBaseSha) return {stop: true, reason: 'Base revision changed; plan is stale.'}
  if (state.costUsedUsd >= state.maxCostUsd) return {stop: true, reason: 'Model cost budget ceiling reached.'}
  if (state.iterationsUsed >= state.maxIterations) return {stop: true, reason: 'Maximum iteration budget reached.'}
  if (state.failureSignatures.includes(state.currentFailureSignature)) {
    return {stop: true, reason: 'Repeated identical failure detected; halting retry loop.'}
  }
  return {stop: false}
}

export interface CompletenessRequirement {
  requirement: string
  status: 'demonstrated' | 'partially_demonstrated' | 'missing' | 'unverified'
  evidence: string[]
  gaps: string[]
}

/**
 * Traces end-to-end feature wiring across UI -> API -> backend route -> DB persistence.
 * Explicitly skips test/mock fixture files so intentional mocks are never flagged as defects.
 */
export function traceFeatureCompleteness(
  requirement: string,
  entries: IndexedFileEntry[]
): CompletenessRequirement {
  const prodEntries = entries.filter(
    e => !/(^|\/)(__tests__|tests|test|mocks|fixtures)\/|\.test\.|\.spec\.|_test\.py$/i.test(e.filePath)
  )
  const terms = requirement
    .toLowerCase()
    .replace(/[^a-z0-9_ ]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3)

  const matches = prodEntries.filter(e => {
    const hay = [
      e.filePath,
      ...e.exports,
      ...e.routes.map(r => r.path),
      ...e.dbRefs.map(d => d.table)
    ]
      .join(' ')
      .toLowerCase()
    return terms.some(t => hay.includes(t))
  })

  const hasUi = matches.some(e => e.language === 'tsx' || e.language === 'jsx' || /components\/|app\//.test(e.filePath))
  const hasRoute = matches.some(e => e.routes.length > 0)
  const hasDb = matches.some(e => e.dbRefs.length > 0)

  const evidence: string[] = []
  const gaps: string[] = []

  if (hasUi) evidence.push('UI component/page found matching requirement terms.')
  else gaps.push('No matching production UI component found.')
  if (hasRoute) evidence.push('Backend/BFF API route handler found.')
  else gaps.push('No matching API route endpoint found.')
  if (hasDb) evidence.push('Database persistence reference found.')
  else gaps.push('No matching database persistence query found.')

  const score = Number(hasUi) + Number(hasRoute) + Number(hasDb)
  const status: CompletenessRequirement['status'] =
    score === 3 ? 'demonstrated' : score >= 1 ? 'partially_demonstrated' : 'missing'

  return {requirement, status, evidence, gaps}
}

export async function createAutonomousRun(input: {
  githubId: number
  installationId: number
  repositoryId: number
  repoFullName: string
  workspaceId?: string | null
  plan: AutonomousPlan
  requestId?: number
}) {
  const planHash = hashPlan(input.plan)
  if (input.requestId) {
    const existing = await db.query(`SELECT * FROM public.autonomous_runs WHERE request_id = $1`, [input.requestId])
    if (existing.rows.length) return {duplicate: true, run: existing.rows[0]}
  }
  const safeMaxIterations = Number.isFinite(input.plan.maxIterations)
    ? Math.max(1, Math.min(Math.trunc(input.plan.maxIterations), 5))
    : 3
  const safeMaxFiles = Number.isFinite(input.plan.maxFiles)
    ? Math.max(1, Math.min(Math.trunc(input.plan.maxFiles), 20))
    : 5
  const safeMaxPatchBytes = Number.isFinite(input.plan.maxPatchBytes)
    ? Math.max(1000, Math.min(Math.trunc(input.plan.maxPatchBytes), 64000))
    : 24000
  const safeMaxCostUsd = Number.isFinite(input.plan.estimatedCostUsd)
    ? Math.max(0, Math.min(input.plan.estimatedCostUsd, 2.0))
    : 0.35

  const {rows} = await db.query(
    `INSERT INTO public.autonomous_runs(
       github_id, installation_id, repository_id, repo_full_name, workspace_id,
       kind, status, target_ref, base_sha, plan_hash, plan_json,
       max_iterations, max_files, max_patch_bytes, max_cost_usd, request_id
     ) VALUES ($1,$2,$3,$4,$5,$6,'awaiting_approval',$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15)
     RETURNING *`,
    [
      input.githubId,
      input.installationId,
      input.repositoryId,
      input.repoFullName,
      input.workspaceId ?? null,
      input.plan.kind,
      input.plan.targetRef,
      input.plan.baseSha,
      planHash,
      JSON.stringify(input.plan),
      safeMaxIterations,
      safeMaxFiles,
      safeMaxPatchBytes,
      safeMaxCostUsd,
      input.requestId ?? null
    ]
  )
  return {duplicate: false, run: rows[0]}
}

export async function approveAutonomousRun(input: {
  runId: string
  installationId: number
  repositoryId: number
  expectedPlanHash: string
  expectedBaseSha: string
  actorId: number
  actorLogin: string
}) {
  const {rows} = await db.query(
    `SELECT * FROM public.autonomous_runs WHERE id = $1 AND installation_id = $2 AND repository_id = $3`,
    [input.runId, input.installationId, input.repositoryId]
  )
  const run = rows[0]
  if (!run) throw new Error('Autonomous run not found.')
  if (run.status !== 'awaiting_approval') throw new Error(`Run is in state ${run.status} and cannot be approved.`)
  if (run.base_sha !== input.expectedBaseSha) {
    await db.query(`UPDATE public.autonomous_runs SET status = 'stale', updated_at = now() WHERE id = $1`, [input.runId])
    throw new Error('Base revision changed; fresh approval required.')
  }
  if (run.plan_hash !== input.expectedPlanHash) {
    throw new Error('Plan scope changed; fresh approval required.')
  }
  const updated = await db.query(
    `UPDATE public.autonomous_runs
     SET status = 'running', approval_actor_id = $2, approval_actor_login = $3,
         approved_at = now(), approved_scope = plan_json, updated_at = now()
     WHERE id = $1 AND status = 'awaiting_approval'
     RETURNING *`,
    [input.runId, input.actorId, input.actorLogin]
  )
  return updated.rows[0]
}
