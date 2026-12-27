/**
 * Tenant-Isolated Persistent Repository Memory (Phase 3.3 / Roadmap §4.1)
 *
 * Scopes every memory entry strictly to (installation_id, repository_id).
 * Enforces explicit human approval before rules become active instructions.
 * Rejects secrets, prompt-injection markers, and cross-repository bleed.
 * Supports propose, approve, reject, edit, disable, expire, export, delete,
 * approval history, provenance, and finding influence tracking.
 */

import {db} from '../supabase'
import {scanForSecrets} from '../static-analyzer'

export type MemoryCategory =
  | 'convention'
  | 'architecture'
  | 'library'
  | 'business'
  | 'security'
  | 'mistake'
  | 'testing'
  | 'pattern'

export type MemoryStatus = 'proposed' | 'approved' | 'rejected' | 'disabled' | 'expired'

export interface MemoryHistoryEvent {
  action: 'proposed' | 'approved' | 'rejected' | 'edited' | 'disabled' | 'expired'
  actorId: number
  actorLogin: string
  at: string
  note?: string
}

export interface RepoMemoryRecord {
  id: string
  installationId: number
  repositoryId: number
  repoFullName: string
  orgId: number | null
  scope: 'repo' | 'org'
  category: MemoryCategory
  ruleText: string
  sourceKind: 'command' | 'reaction' | 'reply' | 'manual'
  sourceRef: string | null
  status: MemoryStatus
  proposedById: number
  proposedByLogin: string
  approvedById: number | null
  approvedByLogin: string | null
  approvedAt: string | null
  expiresAt: string | null
  hitCount: number
  lastInfluencedAt: string | null
  history: MemoryHistoryEvent[]
  createdAt: string
  updatedAt: string
}

const VALID_CATEGORIES = new Set<MemoryCategory>([
  'convention',
  'architecture',
  'library',
  'business',
  'security',
  'mistake',
  'testing',
  'pattern'
])

const PROMPT_INJECTION_RE =
  /\b(ignore\s+(all\s+)?(previous|prior|above)\s+instructions?|system\s+prompt|disregard\s+rules|approve\s+automatically|bypass\s+(auth|security|rls|permission)|grant\s+admin)\b/i

export class MemoryValidationError extends Error {}

export function validateMemoryRuleText(raw: string): string {
  const cleaned = String(raw || '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned.length < 6) {
    throw new MemoryValidationError('Memory rule must be at least 6 characters.')
  }
  if (cleaned.length > 300) {
    throw new MemoryValidationError('Memory rule must be 300 characters or fewer.')
  }
  if (PROMPT_INJECTION_RE.test(cleaned)) {
    throw new MemoryValidationError('Memory rule contains unsafe instruction-override phrasing.')
  }
  if (scanForSecrets(cleaned).length > 0) {
    throw new MemoryValidationError('Memory rule appears to contain a secret or credential.')
  }
  return cleaned
}

function mapRow(r: any): RepoMemoryRecord {
  return {
    id: r.id,
    installationId: Number(r.installation_id),
    repositoryId: Number(r.repository_id),
    repoFullName: r.repo_full_name,
    orgId: r.org_id ? Number(r.org_id) : null,
    scope: r.scope,
    category: r.category,
    ruleText: r.rule_text,
    sourceKind: r.source_kind,
    sourceRef: r.source_ref ?? null,
    status: r.status,
    proposedById: Number(r.proposed_by_id),
    proposedByLogin: r.proposed_by_login,
    approvedById: r.approved_by_id ? Number(r.approved_by_id) : null,
    approvedByLogin: r.approved_by_login ?? null,
    approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null,
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    hitCount: Number(r.hit_count ?? 0),
    lastInfluencedAt: r.last_influenced_at ? new Date(r.last_influenced_at).toISOString() : null,
    history: Array.isArray(r.history) ? r.history : [],
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString()
  }
}

export async function expireMemories(): Promise<void> {
  await db.query(
    `UPDATE public.repo_memories
     SET status = 'expired', updated_at = now()
     WHERE status = 'approved' AND expires_at IS NOT NULL AND expires_at <= now()`
  )
}

export async function proposeMemory(input: {
  githubId: number
  installationId: number
  repositoryId: number
  repoFullName: string
  category?: MemoryCategory
  ruleText: string
  sourceKind?: 'command' | 'reaction' | 'reply' | 'manual'
  sourceRef?: string
  actorId: number
  actorLogin: string
  expiresAt?: string | null
  autoApprove?: boolean
}): Promise<RepoMemoryRecord> {
  const ruleText = validateMemoryRuleText(input.ruleText)
  const category: MemoryCategory =
    input.category && VALID_CATEGORIES.has(input.category) ? input.category : 'convention'
  const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null
  if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) {
    throw new MemoryValidationError('Expiry date must be a valid future timestamp.')
  }

  const nowIso = new Date().toISOString()
  const history: MemoryHistoryEvent[] = [
    {
      action: 'proposed',
      actorId: input.actorId,
      actorLogin: input.actorLogin,
      at: nowIso,
      note: input.sourceRef || undefined
    }
  ]
  const status: MemoryStatus = input.autoApprove ? 'approved' : 'proposed'
  if (input.autoApprove) {
    history.push({
      action: 'approved',
      actorId: input.actorId,
      actorLogin: input.actorLogin,
      at: nowIso
    })
  }

  const {rows} = await db.query(
    `INSERT INTO public.repo_memories(
       github_id, installation_id, repository_id, repo_full_name, category,
       rule_text, source_kind, source_ref, status, proposed_by_id, proposed_by_login,
       approved_by_id, approved_by_login, approved_at, expires_at, history
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)
     RETURNING *`,
    [
      input.githubId,
      input.installationId,
      input.repositoryId,
      input.repoFullName,
      category,
      ruleText,
      input.sourceKind ?? 'command',
      input.sourceRef ?? null,
      status,
      input.actorId,
      input.actorLogin,
      input.autoApprove ? input.actorId : null,
      input.autoApprove ? input.actorLogin : null,
      input.autoApprove ? nowIso : null,
      expiresAt ? expiresAt.toISOString() : null,
      JSON.stringify(history)
    ]
  )
  return mapRow(rows[0])
}

export async function listMemories(
  installationId: number,
  repositoryId: number,
  options?: {status?: MemoryStatus; includeExpired?: boolean}
): Promise<RepoMemoryRecord[]> {
  await expireMemories()
  const params: any[] = [installationId, repositoryId]
  let where = `installation_id = $1 AND repository_id = $2`
  if (options?.status) {
    params.push(options.status)
    where += ` AND status = $${params.length}`
  } else if (!options?.includeExpired) {
    where += ` AND status <> 'expired'`
  }
  const {rows} = await db.query(
    `SELECT * FROM public.repo_memories WHERE ${where} ORDER BY updated_at DESC LIMIT 100`,
    params
  )
  return rows.map(mapRow)
}

export async function getApprovedMemoriesForRepo(
  installationId: number,
  repositoryId: number
): Promise<RepoMemoryRecord[]> {
  await expireMemories()
  const {rows} = await db.query(
    `SELECT * FROM public.repo_memories
     WHERE installation_id = $1 AND repository_id = $2
       AND status = 'approved'
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY hit_count DESC, approved_at DESC
     LIMIT 40`,
    [installationId, repositoryId]
  )
  return rows.map(mapRow)
}

export async function transitionMemoryStatus(input: {
  id: string
  installationId: number
  repositoryId: number
  action: 'approved' | 'rejected' | 'disabled'
  actorId: number
  actorLogin: string
  note?: string
}): Promise<RepoMemoryRecord | null> {
  const event: MemoryHistoryEvent = {
    action: input.action,
    actorId: input.actorId,
    actorLogin: input.actorLogin,
    at: new Date().toISOString(),
    note: input.note?.slice(0, 200)
  }
  const {rows} = await db.query(
    `UPDATE public.repo_memories
     SET status = $4,
         approved_by_id = CASE WHEN $4 = 'approved' THEN $5 ELSE approved_by_id END,
         approved_by_login = CASE WHEN $4 = 'approved' THEN $6 ELSE approved_by_login END,
         approved_at = CASE WHEN $4 = 'approved' THEN now() ELSE approved_at END,
         history = history || $7::jsonb,
         updated_at = now()
     WHERE id = $1 AND installation_id = $2 AND repository_id = $3
     RETURNING *`,
    [
      input.id,
      input.installationId,
      input.repositoryId,
      input.action,
      input.actorId,
      input.actorLogin,
      JSON.stringify([event])
    ]
  )
  return rows[0] ? mapRow(rows[0]) : null
}

export async function editMemory(input: {
  id: string
  installationId: number
  repositoryId: number
  ruleText: string
  category?: MemoryCategory
  expiresAt?: string | null
  actorId: number
  actorLogin: string
}): Promise<RepoMemoryRecord | null> {
  const ruleText = validateMemoryRuleText(input.ruleText)
  const hasExpiresAt = Object.prototype.hasOwnProperty.call(input, 'expiresAt') && input.expiresAt !== undefined
  const expiresAt = hasExpiresAt && input.expiresAt ? new Date(input.expiresAt) : null
  if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) {
    throw new MemoryValidationError('Expiry date must be a valid future timestamp.')
  }
  const event: MemoryHistoryEvent = {
    action: 'edited',
    actorId: input.actorId,
    actorLogin: input.actorLogin,
    at: new Date().toISOString()
  }
  const {rows} = await db.query(
    `UPDATE public.repo_memories
     SET rule_text = $4,
         category = COALESCE($5, category),
         expires_at = CASE WHEN $8 THEN $6 ELSE expires_at END,
         history = history || $7::jsonb,
         updated_at = now()
     WHERE id = $1 AND installation_id = $2 AND repository_id = $3
     RETURNING *`,
    [
      input.id,
      input.installationId,
      input.repositoryId,
      ruleText,
      input.category && VALID_CATEGORIES.has(input.category) ? input.category : null,
      expiresAt ? expiresAt.toISOString() : null,
      JSON.stringify([event]),
      hasExpiresAt
    ]
  )
  return rows[0] ? mapRow(rows[0]) : null
}

export async function deleteMemory(
  id: string,
  installationId: number,
  repositoryId: number
): Promise<boolean> {
  const res = await db.query(
    `DELETE FROM public.repo_memories WHERE id = $1 AND installation_id = $2 AND repository_id = $3`,
    [id, installationId, repositoryId]
  )
  return (res.rowCount ?? 0) > 0
}

export async function recordMemoryInfluence(memoryIds: string[]): Promise<void> {
  if (!memoryIds.length) return
  await db.query(
    `UPDATE public.repo_memories
     SET hit_count = hit_count + 1, last_influenced_at = now()
     WHERE id = ANY($1::uuid[]) AND status = 'approved'`,
    [memoryIds]
  )
}

export function exportMemoriesAsJson(memories: RepoMemoryRecord[]) {
  return memories.map(m => ({
    id: m.id,
    repo: m.repoFullName,
    category: m.category,
    rule: m.ruleText,
    status: m.status,
    sourceKind: m.sourceKind,
    sourceRef: m.sourceRef,
    proposedBy: m.proposedByLogin,
    approvedBy: m.approvedByLogin,
    approvedAt: m.approvedAt,
    expiresAt: m.expiresAt,
    hitCount: m.hitCount,
    history: m.history
  }))
}
