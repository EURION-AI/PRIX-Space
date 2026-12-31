/**
 * Phase 4 Connected Applications Express API Routes
 *
 * Mounted under /api/connected/* with strict session, ownership, and entitlement checks.
 */

import {z} from 'zod'
import {db} from '../supabase'
import {getSessionFromRequest} from '../auth/session'
import {currentAccount} from '../period'
import {hasFeature, normalizePlan} from '../entitlements'
import {authorizeUserRepo, IntelligenceAuthError} from '../intelligence/auth'
import {getStoredIndexEntries} from '../intelligence/indexer'
import {
  addSchemaSource,
  connectRepoToWorkspace,
  createWorkspace,
  deleteWorkspace,
  disconnectSchemaSource,
  listWorkspaces,
  setRepoApproval,
  type PermissionScope,
  type RepoRole,
  type SchemaProvider
} from './workspaces'
import {analyzeImpact} from './impact'
import {compareContracts, extractRoutesFromIndex} from './contracts'
import {loadWorkspaceLinkContext, runRoleAwareContractCheck} from './commands'
import {reviewSqlMigrations} from './database-review'
import {assessReleaseReadiness} from './release-readiness'

export function registerConnectedRoutes(router: any): void {
  router.post('/connected/workspaces', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action} = req.body || {}

    try {
      const account = await currentAccount(session.githubId)
      if (!account || account.installation_status !== 'connected' || !account.github_installation_id) {
        return res.status(403).json({error: 'Connect your GitHub App installation first.'})
      }
      const plan = normalizePlan(account.plan)
      if (!hasFeature(plan, 'cross_repo') && action !== 'list') {
        return res.status(403).json({error: 'Connected workspaces require Pro or higher.'})
      }
      const installationId = Number(account.github_installation_id)

      if (action === 'list') {
        const workspaces = await listWorkspaces(session.githubId, installationId)
        return res.json({workspaces})
      }
      if (action === 'create') {
        const ws = await createWorkspace({
          githubId: session.githubId,
          installationId,
          name: String(req.body.name || ''),
          description: typeof req.body.description === 'string' ? req.body.description : undefined
        })
        return res.json({workspace: ws})
      }
      if (action === 'connect-repo') {
        const wsId = String(req.body.workspaceId || '')
        if (!z.uuid().safeParse(wsId).success) return res.status(400).json({error: 'Invalid workspace ID.'})
        const ctx = await authorizeUserRepo(session.githubId, req.body.repo, Number(req.body.repositoryId))
        const role = (['producer', 'consumer', 'shared'].includes(req.body.role) ? req.body.role : 'shared') as RepoRole
        const scope = (['read_metadata', 'read_contracts', 'propose_pr'].includes(req.body.permissionScope)
          ? req.body.permissionScope
          : 'read_contracts') as PermissionScope
        const row = await connectRepoToWorkspace({
          workspaceId: wsId,
          githubId: session.githubId,
          installationId,
          repositoryId: ctx.repositoryId,
          repoFullName: ctx.repoFullName,
          role,
          permissionScope: scope,
          isPrivate: ctx.isPrivate,
          approve: Boolean(req.body.approve)
        })
        return res.json({repository: row})
      }
      if (action === 'approve-repo' || action === 'revoke-repo') {
        const wsId = String(req.body.workspaceId || '')
        if (!z.uuid().safeParse(wsId).success) return res.status(400).json({error: 'Invalid workspace ID.'})
        const repoId = Number(req.body.repositoryId)
        if (!Number.isSafeInteger(repoId) || repoId <= 0) return res.status(400).json({error: 'Invalid repository ID.'})
        const updated = await setRepoApproval({
          workspaceId: wsId,
          repositoryId: repoId,
          githubId: session.githubId,
          status: action === 'approve-repo' ? 'approved' : 'revoked'
        })
        if (!updated) return res.status(404).json({error: 'Workspace repository not found.'})
        return res.json({repository: updated})
      }
      if (action === 'add-schema') {
        const wsId = String(req.body.workspaceId || '')
        if (!z.uuid().safeParse(wsId).success) return res.status(400).json({error: 'Invalid workspace ID.'})
        const provider = (['supabase', 'postgres', 'prisma', 'drizzle', 'mysql'].includes(req.body.provider)
          ? req.body.provider
          : 'supabase') as SchemaProvider
        const schema = await addSchemaSource({
          workspaceId: wsId,
          githubId: session.githubId,
          installationId,
          provider,
          label: String(req.body.label || 'Schema snapshot'),
          metadataSnapshot: req.body.metadataSnapshot && typeof req.body.metadataSnapshot === 'object'
            ? req.body.metadataSnapshot
            : {}
        })
        return res.json({schemaSource: schema})
      }
      if (action === 'disconnect-schema') {
        const id = String(req.body.schemaId || '')
        if (!z.uuid().safeParse(id).success) return res.status(400).json({error: 'Invalid schema ID.'})
        await disconnectSchemaSource(id, session.githubId)
        return res.json({disconnected: true})
      }
      if (action === 'delete') {
        const id = String(req.body.workspaceId || '')
        if (!z.uuid().safeParse(id).success) return res.status(400).json({error: 'Invalid workspace ID.'})
        await deleteWorkspace(id, session.githubId)
        return res.json({deleted: true})
      }
      return res.status(400).json({error: 'Invalid workspace action.'})
    } catch (err: any) {
      if (err instanceof IntelligenceAuthError) return res.status(err.status).json({error: err.message})
      const msg = typeof err?.message === 'string' ? err.message : ''
      if (
        msg.startsWith('Workspace name') ||
        msg.startsWith('Workspace not found') ||
        msg.startsWith('Schema source metadata')
      ) {
        return res.status(400).json({error: msg})
      }
      return res.status(500).json({error: 'Workspace request failed. Please retry.'})
    }
  })

  router.post('/connected/analyze', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action, repo, repositoryId} = req.body || {}
    try {
      const ctx = await authorizeUserRepo(
        session.githubId,
        repo,
        Number(repositoryId),
        action === 'db-review' ? 'db_aware_reviews' : 'cross_repo'
      )

      if (action === 'impact') {
        const explicitTargets = Array.isArray(req.body.targets)
          ? req.body.targets.map(String).map((s: string) => s.trim()).filter(Boolean)
          : []
        const workspaceId =
          typeof req.body.workspaceId === 'string' && z.uuid().safeParse(req.body.workspaceId).success
            ? req.body.workspaceId
            : undefined
        const [local, linkCtx] = await Promise.all([
          getStoredIndexEntries(ctx.installationId, ctx.repositoryId),
          loadWorkspaceLinkContext(ctx.installationId, ctx.repositoryId, workspaceId)
        ])
        const derivedRoutes = new Set<string>()
        const derivedTables = new Set<string>()
        if (!explicitTargets.length) {
          for (const e of local.entries) {
            for (const r of e.routes) {
              for (const seg of r.path.split('/')) {
                if (seg && !seg.startsWith(':') && !seg.startsWith('{') && seg !== 'api' && seg.length >= 2) {
                  derivedRoutes.add(seg.toLowerCase())
                }
              }
            }
            for (const d of e.dbRefs) {
              if (d.table && d.table.length >= 2) derivedTables.add(d.table.toLowerCase())
            }
          }
        }
        const targets = explicitTargets.length
          ? explicitTargets
          : Array.from(new Set([...derivedRoutes, ...derivedTables])).slice(0, 25)
        const {linked} = linkCtx
        const linkedIndexes = await Promise.all(
          linked.map(lr => getStoredIndexEntries(lr.installationId, lr.repositoryId))
        )
        const linkedRepos = linked.map((lr, idx) => ({
          repoFullName: lr.repoFullName,
          isPrivate: lr.isPrivate,
          approved: true,
          entries: linkedIndexes[idx].entries
        }))
        const report = analyzeImpact({
          sourceRepo: ctx.repoFullName,
          sourceIsPrivate: ctx.isPrivate,
          changedTargets: targets,
          localEntries: local.entries,
          linkedRepos
        })
        return res.json({report})
      }
      if (action === 'contracts') {
        const producerIdx = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId)
        const expectations = Array.isArray(req.body.expectations) ? req.body.expectations : []
        if (expectations.length > 0) {
          const report = compareContracts(extractRoutesFromIndex(producerIdx.entries), expectations)
          return res.json({report})
        }
        const workspaceId =
          typeof req.body.workspaceId === 'string' && z.uuid().safeParse(req.body.workspaceId).success
            ? req.body.workspaceId
            : undefined
        const outcome = await runRoleAwareContractCheck({
          repoFullName: ctx.repoFullName,
          repositoryId: ctx.repositoryId,
          installationId: ctx.installationId,
          isPrivate: ctx.isPrivate,
          entries: producerIdx.entries,
          workspaceId,
          redactPrivate: false
        })
        return res.json({
          report: outcome.report,
          mode: outcome.mode,
          linkedPeerCount: outcome.linkedPeerCount
        })
      }
      if (action === 'db-review') {
        const migrations = Array.isArray(req.body.migrations) ? req.body.migrations : []
        const result = reviewSqlMigrations(migrations, {provider: req.body.provider || 'supabase'})
        return res.json({result})
      }
      if (action === 'release-readiness') {
        const env = ['preview', 'staging', 'production'].includes(req.body.environment)
          ? req.body.environment
          : 'staging'
        const report = assessReleaseReadiness({
          repoFullName: ctx.repoFullName,
          commitSha: ctx.commitSha,
          environment: env,
          ...(req.body.evidence || {})
        })
        await db.query(
          `INSERT INTO public.release_readiness_reports(
             github_id, repository_id, repo_full_name, commit_sha, environment, status,
             blockers, follow_ups, manual_checks, missing_evidence, evidence_timestamps
           ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb)`,
          [
            ctx.githubId, ctx.repositoryId, ctx.repoFullName, ctx.commitSha, env, report.status,
            JSON.stringify(report.blockers), JSON.stringify(report.followUps), JSON.stringify(report.manualChecks),
            JSON.stringify(report.missingEvidence), JSON.stringify(report.evidenceTimestamps)
          ]
        )
        return res.json({report})
      }
      return res.status(400).json({error: 'Invalid analyze action.'})
    } catch (err: any) {
      if (err instanceof IntelligenceAuthError) return res.status(err.status).json({error: err.message})
      return res.status(500).json({error: 'Analysis failed. Please retry.'})
    }
  })
}
