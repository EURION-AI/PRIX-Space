/**
 * Connected Workspaces (Phase 4.1 / Roadmap §3.5)
 *
 * Explicitly links producer repositories, consumer repositories, and read-only
 * schema metadata sources. Never infers cross-repo access solely from account ownership.
 */

import {db} from '../supabase'

export type RepoRole = 'producer' | 'consumer' | 'shared'
export type PermissionScope = 'read_metadata' | 'read_contracts' | 'propose_pr'
export type SchemaProvider = 'supabase' | 'postgres' | 'prisma' | 'drizzle' | 'mysql'

export async function createWorkspace(input: {
  githubId: number
  installationId: number
  name: string
  description?: string
}) {
  const cleanName = String(input.name || '').trim().slice(0, 80)
  if (cleanName.length < 2) throw new Error('Workspace name must be at least 2 characters.')
  const {rows} = await db.query(
    `INSERT INTO public.connected_workspaces(github_id, installation_id, name, description)
     VALUES ($1,$2,$3,$4) RETURNING *`,
    [input.githubId, input.installationId, cleanName, input.description?.trim().slice(0, 300) ?? null]
  )
  return rows[0]
}

export async function listWorkspaces(githubId: number, installationId: number) {
  const wsRes = await db.query(
    `SELECT * FROM public.connected_workspaces
     WHERE github_id = $1 AND installation_id = $2 AND status = 'active'
     ORDER BY created_at DESC LIMIT 30`,
    [githubId, installationId]
  )
  const workspaces = wsRes.rows
  if (!workspaces.length) return []
  const ids = workspaces.map(w => w.id)
  const reposRes = await db.query(
    `SELECT * FROM public.workspace_repositories WHERE workspace_id = ANY($1::uuid[]) ORDER BY repo_full_name ASC`,
    [ids]
  )
  const schemasRes = await db.query(
    `SELECT id, workspace_id, provider, label, access_mode, status, last_synced_at, created_at
     FROM public.workspace_schema_sources WHERE workspace_id = ANY($1::uuid[]) AND status = 'active'`,
    [ids]
  )
  return workspaces.map(w => ({
    ...w,
    repositories: reposRes.rows.filter(r => r.workspace_id === w.id),
    schemaSources: schemasRes.rows.filter(s => s.workspace_id === w.id)
  }))
}

export async function connectRepoToWorkspace(input: {
  workspaceId: string
  githubId: number
  installationId: number
  repositoryId: number
  repoFullName: string
  role: RepoRole
  permissionScope: PermissionScope
  isPrivate: boolean
  approve?: boolean
}) {
  const ws = await db.query(
    `SELECT id FROM public.connected_workspaces WHERE id = $1 AND github_id = $2 AND installation_id = $3 AND status = 'active'`,
    [input.workspaceId, input.githubId, input.installationId]
  )
  if (!ws.rows.length) throw new Error('Workspace not found or unauthorized.')

  const status = input.approve ? 'approved' : 'pending'
  const {rows} = await db.query(
    `INSERT INTO public.workspace_repositories(
       workspace_id, repository_id, installation_id, github_id, repo_full_name,
       role, permission_scope, approval_status, approved_by_id, approved_at, is_private
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (workspace_id, repository_id)
     DO UPDATE SET
       role = EXCLUDED.role,
       permission_scope = EXCLUDED.permission_scope,
       approval_status = EXCLUDED.approval_status,
       approved_by_id = EXCLUDED.approved_by_id,
       approved_at = EXCLUDED.approved_at,
       is_private = EXCLUDED.is_private,
       updated_at = now()
     RETURNING *`,
    [
      input.workspaceId,
      input.repositoryId,
      input.installationId,
      input.githubId,
      input.repoFullName,
      input.role,
      input.permissionScope,
      status,
      input.approve ? input.githubId : null,
      input.approve ? new Date().toISOString() : null,
      input.isPrivate
    ]
  )
  return rows[0]
}

export async function setRepoApproval(input: {
  workspaceId: string
  repositoryId: number
  githubId: number
  status: 'approved' | 'revoked'
}) {
  const {rows} = await db.query(
    `UPDATE public.workspace_repositories
     SET approval_status = $4,
         approved_by_id = CASE WHEN $4 = 'approved' THEN $3 ELSE approved_by_id END,
         approved_at = CASE WHEN $4 = 'approved' THEN now() ELSE approved_at END,
         updated_at = now()
     WHERE workspace_id = $1 AND repository_id = $2 AND github_id = $3
     RETURNING *`,
    [input.workspaceId, input.repositoryId, input.githubId, input.status]
  )
  return rows[0] ?? null
}

export async function addSchemaSource(input: {
  workspaceId: string
  githubId: number
  installationId: number
  provider: SchemaProvider
  label: string
  metadataSnapshot?: Record<string, unknown>
}) {
  // Never store credentials or unbounded blobs inside metadata_snapshot
  const raw = JSON.stringify(input.metadataSnapshot ?? {})
  if (raw.length > 65_536) {
    throw new Error('Schema source metadata snapshot exceeds the 64 KB limit.')
  }
  if (/password|secret|private_key|service_role|postgres:\/\//i.test(raw)) {
    throw new Error('Schema source metadata must not contain credentials or connection strings.')
  }
  const ws = await db.query(
    `SELECT id FROM public.connected_workspaces WHERE id = $1 AND github_id = $2 AND installation_id = $3`,
    [input.workspaceId, input.githubId, input.installationId]
  )
  if (!ws.rows.length) throw new Error('Workspace not found or unauthorized.')

  const {rows} = await db.query(
    `INSERT INTO public.workspace_schema_sources(
       workspace_id, github_id, installation_id, provider, label, access_mode, metadata_snapshot, last_synced_at
     ) VALUES ($1,$2,$3,$4,$5,'read_only_metadata',$6::jsonb,now())
     RETURNING id, workspace_id, provider, label, access_mode, status, last_synced_at, created_at`,
    [
      input.workspaceId,
      input.githubId,
      input.installationId,
      input.provider,
      input.label.trim().slice(0, 80),
      raw
    ]
  )
  return rows[0]
}

export async function disconnectSchemaSource(id: string, githubId: number): Promise<boolean> {
  const res = await db.query(
    `UPDATE public.workspace_schema_sources
     SET status = 'disconnected', metadata_snapshot = '{}'::jsonb, updated_at = now()
     WHERE id = $1 AND github_id = $2`,
    [id, githubId]
  )
  return (res.rowCount ?? 0) > 0
}

export async function deleteWorkspace(id: string, githubId: number): Promise<boolean> {
  const res = await db.query(
    `DELETE FROM public.connected_workspaces WHERE id = $1 AND github_id = $2`,
    [id, githubId]
  )
  return (res.rowCount ?? 0) > 0
}
