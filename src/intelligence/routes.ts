/**
 * Phase 3 Intelligence & Entitlements Express API Routes
 *
 * Mounted under /api:
 *   - GET/POST /api/entitlements
 *   - POST /api/intelligence/index
 *   - POST /api/intelligence/audits
 *   - POST /api/intelligence/memory
 *   - POST /api/intelligence/chat
 *   - POST /api/intelligence/docs
 *
 * Every endpoint enforces signed session auth, installation/repo ownership,
 * private-repo tier checks, and plan capabilities strictly on the backend.
 */

import {z} from 'zod'
import {db} from '../supabase'
import {getSessionFromRequest} from '../auth/session'
import {currentAccount} from '../period'
import {buildSanitizedUsage} from '../entitlements'
import {authorizeUserRepo, IntelligenceAuthError} from './auth'
import {getStoredIndexEntries, indexRepository} from './indexer'
import {
  createIssueForFinding,
  runRepositoryAudit,
  updateFindingStatus,
  upsertAuditSchedule,
  type AuditScope,
  type FindingStatus
} from './audit'
import {
  deleteMemory,
  editMemory,
  exportMemoriesAsJson,
  listMemories,
  MemoryValidationError,
  proposeMemory,
  transitionMemoryStatus,
  type MemoryCategory,
  type MemoryStatus
} from './memory'
import {askRepository} from './chat'
import {generateAndSaveDocsProposal, publishDocsProposalAsDraftPr, type DocsKind} from './docs'

function sendErr(res: any, err: any) {
  if (err instanceof IntelligenceAuthError) {
    return res.status(err.status).json({
      error: err.message,
      ...(err.code ? {code: err.code} : {})
    })
  }
  if (err instanceof MemoryValidationError) {
    return res.status(400).json({error: err.message})
  }
  return res.status(500).json({error: 'Intelligence request failed. Please retry.'})
}

export function registerIntelligenceRoutes(router: any): void {
  // Centralized sanitized capabilities & usage summary
  const handleEntitlements = async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    try {
      const account = await currentAccount(session.githubId)
      if (!account) return res.status(404).json({error: 'Account not found'})
      return res.json(buildSanitizedUsage(account))
    } catch {
      return res.status(503).json({error: 'Unable to load entitlements.'})
    }
  }
  router.get('/entitlements', handleEntitlements)
  router.post('/entitlements', handleEntitlements)

  // Repository Indexing
  router.post('/intelligence/index', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action, repo, repositoryId, forceFull} = req.body || {}
    if (!['status', 'refresh'].includes(action)) return res.status(400).json({error: 'Invalid index action.'})
    try {
      const ctx = await authorizeUserRepo(session.githubId, repo, Number(repositoryId), 'repo_index')
      if (action === 'status') {
        const stored = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId)
        return res.json({
          state: stored.state,
          commitSha: stored.commitSha,
          latestCommitSha: ctx.commitSha,
          stale: Boolean(stored.commitSha && stored.commitSha !== ctx.commitSha),
          entryCount: stored.entries.length
        })
      }
      const result = await indexRepository(ctx, {forceFull: Boolean(forceFull)})
      return res.json({
        commitSha: result.commitSha,
        indexedCount: result.indexedCount,
        reusedCount: result.reusedCount,
        totalEntries: result.entries.length,
        truncated: result.truncated,
        invalidatedDependents: result.invalidatedDependents.length
      })
    } catch (err) {
      return sendErr(res, err)
    }
  })

  // Repository Health Audits
  router.post('/intelligence/audits', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action, repo, repositoryId} = req.body || {}
    try {
      const isReadAction = ['list', 'get', 'download', 'compare'].includes(action)
      const ctx = await authorizeUserRepo(
        session.githubId,
        repo,
        Number(repositoryId),
        action === 'schedule' ? 'scheduled_audits' : isReadAction ? undefined : 'repo_audit'
      )

      if (action === 'list') {
        const audits = (
          await db.query(
            `SELECT id, commit_sha, scope, status, progress_step, findings_count, summary, diff_summary,
                    cost_budget_usd, cost_used_usd, created_at, completed_at
             FROM public.repo_audits
             WHERE installation_id = $1 AND repository_id = $2
             ORDER BY created_at DESC LIMIT 25`,
            [ctx.installationId, ctx.repositoryId]
          )
        ).rows
        const schedule = (
          await db.query(
            `SELECT frequency, scope, max_cost_usd, enabled, next_run_at, last_run_at
             FROM public.repo_audit_schedules
             WHERE installation_id = $1 AND repository_id = $2`,
            [ctx.installationId, ctx.repositoryId]
          )
        ).rows[0] ?? null
        return res.json({audits, schedule, commitSha: ctx.commitSha})
      }

      if (action === 'get') {
        const auditId = String(req.body.auditId || '')
        if (!z.uuid().safeParse(auditId).success) return res.status(400).json({error: 'Invalid audit ID.'})
        const audit = (
          await db.query(
            `SELECT * FROM public.repo_audits WHERE id = $1 AND installation_id = $2 AND repository_id = $3`,
            [auditId, ctx.installationId, ctx.repositoryId]
          )
        ).rows[0]
        if (!audit) return res.status(404).json({error: 'Audit not found.'})
        const findings = (
          await db.query(
            `SELECT * FROM public.repo_audit_findings
             WHERE audit_id = $1 AND installation_id = $2 AND repository_id = $3
             ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, file_path ASC`,
            [auditId, ctx.installationId, ctx.repositoryId]
          )
        ).rows
        return res.json({audit, findings})
      }

      if (action === 'download') {
        const auditId = String(req.body.auditId || '')
        if (!z.uuid().safeParse(auditId).success) return res.status(400).json({error: 'Invalid audit ID.'})
        const audit = (
          await db.query(
            `SELECT repo_full_name, commit_sha, report_md FROM public.repo_audits
             WHERE id = $1 AND installation_id = $2 AND repository_id = $3`,
            [auditId, ctx.installationId, ctx.repositoryId]
          )
        ).rows[0]
        if (!audit?.report_md) return res.status(404).json({error: 'Audit report not available.'})
        return res.json({
          filename: `prix-audit-${audit.repo_full_name.replace('/', '-')}-${String(audit.commit_sha).slice(0, 8)}.md`,
          markdown: audit.report_md
        })
      }

      if (action === 'run') {
        const scope = (['full', 'performance', 'dependencies', 'database', 'architecture'].includes(req.body.scope)
          ? req.body.scope
          : 'full') as AuditScope
        const rawBudget = Number(req.body.costBudgetUsd)
        const costBudgetUsd = Number.isFinite(rawBudget) ? Math.max(0, Math.min(rawBudget, 2.0)) : 0.25
        const result = await runRepositoryAudit(ctx, {
          scope,
          actorId: session.githubId,
          actorLogin: session.username,
          costBudgetUsd,
          forceFullIndex: Boolean(req.body.forceFull)
        })
        return res.json(result)
      }

      if (action === 'cancel') {
        const auditId = String(req.body.auditId || '')
        if (!z.uuid().safeParse(auditId).success) return res.status(400).json({error: 'Invalid audit ID.'})
        const updated = await db.query(
          `UPDATE public.repo_audits SET status = 'cancelled', progress_step = 'cancelled', updated_at = now()
           WHERE id = $1 AND installation_id = $2 AND repository_id = $3 AND status IN ('queued','running')
           RETURNING id, status`,
          [auditId, ctx.installationId, ctx.repositoryId]
        )
        if (!updated.rows.length) return res.status(409).json({error: 'Audit cannot be cancelled.'})
        return res.json(updated.rows[0])
      }

      if (action === 'update-finding') {
        const findingId = String(req.body.findingId || '')
        const status = String(req.body.status || '') as FindingStatus
        if (
          !z.uuid().safeParse(findingId).success ||
          !['open', 'resolved', 'false-positive', 'accepted-risk', 'suppressed'].includes(status)
        ) {
          return res.status(400).json({error: 'Invalid finding update request.'})
        }
        const updated = await updateFindingStatus({
          id: findingId,
          installationId: ctx.installationId,
          repositoryId: ctx.repositoryId,
          status,
          reason: typeof req.body.reason === 'string' ? req.body.reason : undefined,
          until: typeof req.body.until === 'string' ? req.body.until : null
        })
        if (!updated) return res.status(404).json({error: 'Finding not found.'})
        return res.json({finding: updated})
      }

      if (action === 'create-issue') {
        const findingId = String(req.body.findingId || '')
        if (!z.uuid().safeParse(findingId).success || req.body.approved !== true) {
          return res.status(400).json({error: 'Explicit approval and valid finding ID required.'})
        }
        const issue = await createIssueForFinding(ctx, findingId)
        return res.json(issue)
      }

      if (action === 'schedule') {
        const frequency = ['daily', 'weekly', 'biweekly', 'paused'].includes(req.body.frequency)
          ? req.body.frequency
          : 'weekly'
        const scope = (['full', 'performance', 'dependencies', 'database', 'architecture'].includes(req.body.scope)
          ? req.body.scope
          : 'full') as AuditScope
        const rawMaxCost = Number(req.body.maxCostUsd)
        const maxCostUsd = Number.isFinite(rawMaxCost) ? Math.max(0, Math.min(rawMaxCost, 2.0)) : 0.25
        const schedule = await upsertAuditSchedule({
          githubId: session.githubId,
          installationId: ctx.installationId,
          repositoryId: ctx.repositoryId,
          repoFullName: ctx.repoFullName,
          frequency,
          scope,
          maxCostUsd,
          enabled: Boolean(req.body.enabled)
        })
        return res.json({schedule})
      }

      if (action === 'compare') {
        const {fromAuditId, toAuditId} = req.body
        if (!z.uuid().safeParse(fromAuditId).success || !z.uuid().safeParse(toAuditId).success) {
          return res.status(400).json({error: 'Two valid audit IDs are required.'})
        }
        const fromRows = (
          await db.query(
            `SELECT finding_key, title, severity FROM public.repo_audit_findings WHERE audit_id = $1 AND installation_id = $2 AND repository_id = $3`,
            [fromAuditId, ctx.installationId, ctx.repositoryId]
          )
        ).rows
        const toRows = (
          await db.query(
            `SELECT finding_key, title, severity FROM public.repo_audit_findings WHERE audit_id = $1 AND installation_id = $2 AND repository_id = $3`,
            [toAuditId, ctx.installationId, ctx.repositoryId]
          )
        ).rows
        const fromMap = new Map(fromRows.map(r => [r.finding_key, r]))
        const toMap = new Map(toRows.map(r => [r.finding_key, r]))
        return res.json({
          added: toRows.filter(r => !fromMap.has(r.finding_key)),
          resolved: fromRows.filter(r => !toMap.has(r.finding_key)),
          unchanged: toRows.filter(r => fromMap.has(r.finding_key))
        })
      }

      return res.status(400).json({error: 'Invalid audit action.'})
    } catch (err) {
      return sendErr(res, err)
    }
  })

  // Tenant-Isolated Repository Memory
  router.post('/intelligence/memory', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action, repo, repositoryId} = req.body || {}
    try {
      const ctx = await authorizeUserRepo(
        session.githubId,
        repo,
        Number(repositoryId),
        action === 'list' || action === 'export' ? undefined : 'repo_memory'
      )

      if (action === 'list') {
        const status = typeof req.body.status === 'string' ? (req.body.status as MemoryStatus) : undefined
        const memories = await listMemories(ctx.installationId, ctx.repositoryId, {
          status,
          includeExpired: Boolean(req.body.includeExpired)
        })
        return res.json({memories})
      }
      if (action === 'export') {
        const memories = await listMemories(ctx.installationId, ctx.repositoryId, {includeExpired: true})
        return res.json({memories: exportMemoriesAsJson(memories)})
      }
      if (action === 'propose') {
        const memory = await proposeMemory({
          githubId: session.githubId,
          installationId: ctx.installationId,
          repositoryId: ctx.repositoryId,
          repoFullName: ctx.repoFullName,
          category: req.body.category as MemoryCategory,
          ruleText: String(req.body.ruleText || ''),
          sourceKind: 'manual',
          actorId: session.githubId,
          actorLogin: session.username,
          expiresAt: req.body.expiresAt || null,
          autoApprove: Boolean(req.body.approve)
        })
        return res.json({memory})
      }
      if (action === 'approve' || action === 'reject' || action === 'disable') {
        const id = String(req.body.id || '')
        if (!z.uuid().safeParse(id).success) return res.status(400).json({error: 'Invalid memory ID.'})
        const mapped = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'disabled'
        const memory = await transitionMemoryStatus({
          id,
          installationId: ctx.installationId,
          repositoryId: ctx.repositoryId,
          action: mapped,
          actorId: session.githubId,
          actorLogin: session.username,
          note: typeof req.body.note === 'string' ? req.body.note : undefined
        })
        if (!memory) return res.status(404).json({error: 'Memory not found.'})
        return res.json({memory})
      }
      if (action === 'edit') {
        const id = String(req.body.id || '')
        if (!z.uuid().safeParse(id).success) return res.status(400).json({error: 'Invalid memory ID.'})
        const editInput: Parameters<typeof editMemory>[0] = {
          id,
          installationId: ctx.installationId,
          repositoryId: ctx.repositoryId,
          ruleText: String(req.body.ruleText || ''),
          category: req.body.category as MemoryCategory,
          actorId: session.githubId,
          actorLogin: session.username
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'expiresAt')) {
          editInput.expiresAt = req.body.expiresAt || null
        }
        const memory = await editMemory(editInput)
        if (!memory) return res.status(404).json({error: 'Memory not found.'})
        return res.json({memory})
      }
      if (action === 'delete') {
        const id = String(req.body.id || '')
        if (!z.uuid().safeParse(id).success) return res.status(400).json({error: 'Invalid memory ID.'})
        const deleted = await deleteMemory(id, ctx.installationId, ctx.repositoryId)
        if (!deleted) return res.status(404).json({error: 'Memory not found.'})
        return res.json({deleted: true})
      }
      return res.status(400).json({error: 'Invalid memory action.'})
    } catch (err) {
      return sendErr(res, err)
    }
  })

  // Repository-Scoped Q&A & Chat
  router.post('/intelligence/chat', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action, repo, repositoryId} = req.body || {}
    try {
      const ctx = await authorizeUserRepo(session.githubId, repo, Number(repositoryId), 'repo_chat')

      if (action === 'list-conversations') {
        const conversations = (
          await db.query(
            `SELECT id, title, commit_sha, created_at, updated_at
             FROM public.repo_chat_conversations
             WHERE github_id = $1 AND installation_id = $2 AND repository_id = $3
             ORDER BY updated_at DESC LIMIT 30`,
            [session.githubId, ctx.installationId, ctx.repositoryId]
          )
        ).rows
        return res.json({conversations})
      }

      if (action === 'history') {
        const conversationId = String(req.body.conversationId || '')
        if (!z.uuid().safeParse(conversationId).success) return res.status(400).json({error: 'Invalid conversation ID.'})
        const conv = (
          await db.query(
            `SELECT id FROM public.repo_chat_conversations
             WHERE id = $1 AND github_id = $2 AND installation_id = $3 AND repository_id = $4`,
            [conversationId, session.githubId, ctx.installationId, ctx.repositoryId]
          )
        ).rows[0]
        if (!conv) return res.status(404).json({error: 'Conversation not found.'})
        const messages = (
          await db.query(
            `SELECT id, role, content, citations, evidence, inferences, limitations, mermaid, commit_sha, created_at
             FROM public.repo_chat_messages WHERE conversation_id = $1 ORDER BY created_at ASC LIMIT 100`,
            [conversationId]
          )
        ).rows
        return res.json({messages})
      }

      if (action === 'ask') {
        const convId = typeof req.body.conversationId === 'string' && req.body.conversationId
          ? req.body.conversationId
          : undefined
        if (convId && !z.uuid().safeParse(convId).success) {
          return res.status(400).json({error: 'Invalid conversation ID.'})
        }
        const answer = await askRepository(ctx, String(req.body.question || ''), convId)
        return res.json(answer)
      }

      if (action === 'delete-conversation') {
        const conversationId = String(req.body.conversationId || '')
        if (!z.uuid().safeParse(conversationId).success) return res.status(400).json({error: 'Invalid conversation ID.'})
        const del = await db.query(
          `DELETE FROM public.repo_chat_conversations
           WHERE id = $1 AND github_id = $2 AND installation_id = $3 AND repository_id = $4`,
          [conversationId, session.githubId, ctx.installationId, ctx.repositoryId]
        )
        if (!del.rowCount) return res.status(404).json({error: 'Conversation not found.'})
        return res.json({deleted: true})
      }

      return res.status(400).json({error: 'Invalid chat action.'})
    } catch (err) {
      return sendErr(res, err)
    }
  })

  // Automatic Documentation Proposals
  router.post('/intelligence/docs', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action, repo, repositoryId} = req.body || {}
    try {
      const ctx = await authorizeUserRepo(session.githubId, repo, Number(repositoryId), 'auto_docs')

      if (action === 'list') {
        const proposals = (
          await db.query(
            `SELECT id, kind, target_path, diff_summary, stale_docs, status, pr_number, pr_url, branch_name, commit_sha, content_md, created_at
             FROM public.repo_docs_proposals
             WHERE installation_id = $1 AND repository_id = $2
             ORDER BY created_at DESC LIMIT 20`,
            [ctx.installationId, ctx.repositoryId]
          )
        ).rows
        return res.json({proposals, commitSha: ctx.commitSha})
      }

      if (action === 'generate') {
        const kind = (['gaps', 'readme', 'api', 'architecture', 'changelog'].includes(req.body.kind)
          ? req.body.kind
          : 'gaps') as DocsKind
        const proposal = await generateAndSaveDocsProposal(ctx, kind)
        return res.json({proposal})
      }

      if (action === 'propose-pr') {
        const proposalId = String(req.body.proposalId || '')
        if (!z.uuid().safeParse(proposalId).success || req.body.approved !== true) {
          return res.status(400).json({error: 'Explicit approval and valid proposal ID required.'})
        }
        const pr = await publishDocsProposalAsDraftPr(ctx, proposalId)
        return res.json(pr)
      }

      return res.status(400).json({error: 'Invalid docs action.'})
    } catch (err) {
      return sendErr(res, err)
    }
  })
}
