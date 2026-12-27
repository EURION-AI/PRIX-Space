/**
 * Phase 6 — Organization RBAC, Standards Precedence & Seat Protection (Roadmap §9, §14)
 */

import {createHash, randomBytes} from 'node:crypto'
import {db} from '../supabase'
import {withTransaction} from '../billing/ledger'

export type OrgRole = 'owner' | 'admin' | 'maintainer' | 'developer' | 'viewer' | 'billing_admin'

export type OrgPermission =
  | 'org:read'
  | 'org:delete'
  | 'org:transfer_ownership'
  | 'members:invite'
  | 'members:remove'
  | 'members:change_role'
  | 'billing:manage'
  | 'billing:view'
  | 'standards:write'
  | 'standards:read'
  | 'repos:configure'
  | 'repos:run_commands'
  | 'analytics:view'

export const ROLE_PERMISSIONS: Record<OrgRole, ReadonlySet<OrgPermission>> = {
  owner: new Set([
    'org:read', 'org:delete', 'org:transfer_ownership',
    'members:invite', 'members:remove', 'members:change_role',
    'billing:manage', 'billing:view',
    'standards:write', 'standards:read',
    'repos:configure', 'repos:run_commands', 'analytics:view'
  ]),
  admin: new Set([
    'org:read',
    'members:invite', 'members:remove', 'members:change_role',
    'billing:view',
    'standards:write', 'standards:read',
    'repos:configure', 'repos:run_commands', 'analytics:view'
  ]),
  maintainer: new Set([
    'org:read',
    'standards:write', 'standards:read',
    'repos:configure', 'repos:run_commands', 'analytics:view'
  ]),
  developer: new Set([
    'org:read', 'standards:read', 'repos:run_commands'
  ]),
  viewer: new Set([
    'org:read', 'standards:read', 'analytics:view'
  ]),
  billing_admin: new Set([
    'org:read', 'billing:manage', 'billing:view', 'analytics:view'
  ])
}

export function hasOrgPermission(role: OrgRole | null | undefined, perm: OrgPermission): boolean {
  if (!role) return false
  return ROLE_PERMISSIONS[role]?.has(perm) ?? false
}

/**
 * Policy precedence: Organization standards > Repository approved memory > .prix.yml rules > User preferences.
 * Never permits untrusted PR text to override trusted policies.
 */
export function resolveEffectiveRules(input: {
  orgStandards: string[]
  repoMemories: string[]
  prixConfigRules: string[]
  userPreferences?: string[]
}): Array<{source: 'org' | 'repo' | 'config' | 'user'; rule: string}> {
  const seen = new Set<string>()
  const out: Array<{source: 'org' | 'repo' | 'config' | 'user'; rule: string}> = []
  const add = (source: 'org' | 'repo' | 'config' | 'user', items: string[]) => {
    for (const raw of items) {
      const rule = raw.trim()
      const norm = rule.toLowerCase()
      if (!rule || seen.has(norm)) continue
      seen.add(norm)
      out.push({source, rule})
    }
  }
  add('org', input.orgStandards)
  add('repo', input.repoMemories)
  add('config', input.prixConfigRules)
  add('user', input.userPreferences ?? [])
  return out
}

export function hashInvitationToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex')
}

export function generateInvitationToken(): {raw: string; hash: string} {
  const raw = randomBytes(24).toString('base64url')
  return {raw, hash: hashInvitationToken(raw)}
}

export async function recordPermissionAudit(input: {
  orgId: number
  actorId: number
  actorLogin: string
  targetGithubId?: number | null
  action: string
  detail?: Record<string, unknown>
}) {
  await db.query(
    `INSERT INTO public.org_permission_audit(org_id, actor_id, actor_login, target_github_id, action, detail)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [input.orgId, input.actorId, input.actorLogin, input.targetGithubId ?? null, input.action, JSON.stringify(input.detail ?? {})]
  )
}

/**
 * Safely removes a member or demotes an owner while guaranteeing at least one active owner remains.
 */
export async function changeMemberRoleSafe(input: {
  orgId: number
  targetGithubId: number
  newRole: OrgRole | 'removed'
  actorId: number
  actorLogin: string
}) {
  return withTransaction(async client => {
    const ownersRes = await client.query(
      `SELECT github_id FROM public.org_memberships WHERE org_id = $1 AND role = 'owner' AND status = 'active' FOR UPDATE`,
      [input.orgId]
    )
    const targetRes = await client.query(
      `SELECT role, status FROM public.org_memberships WHERE org_id = $1 AND github_id = $2 FOR UPDATE`,
      [input.orgId, input.targetGithubId]
    )
    const targetRow = targetRes.rows[0]
    if (!targetRow || targetRow.status !== 'active') {
      throw new Error('Active organization member not found.')
    }

    const isTargetOwner = targetRow.role === 'owner'
    if (isTargetOwner && input.newRole !== 'owner' && ownersRes.rows.length <= 1) {
      throw new Error('Cannot remove or demote the last active organization owner.')
    }

    if (input.newRole === 'removed') {
      await client.query(
        `UPDATE public.org_memberships SET status = 'removed', updated_at = now()
         WHERE org_id = $1 AND github_id = $2 AND status = 'active'`,
        [input.orgId, input.targetGithubId]
      )
    } else {
      await client.query(
        `UPDATE public.org_memberships SET role = $3, updated_at = now()
         WHERE org_id = $1 AND github_id = $2 AND status = 'active'`,
        [input.orgId, input.targetGithubId, input.newRole]
      )
    }

    await client.query(
      `INSERT INTO public.org_permission_audit(org_id, actor_id, actor_login, target_github_id, action, detail)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [
        input.orgId, input.actorId, input.actorLogin, input.targetGithubId,
        input.newRole === 'removed' ? 'member_removed' : 'role_changed',
        JSON.stringify({newRole: input.newRole})
      ]
    )
    return {ok: true}
  })
}
