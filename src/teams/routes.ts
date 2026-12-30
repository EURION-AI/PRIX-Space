/**
 * Phase 6 Team Expansion Express API Routes
 *
 * Mounted under /api/teams/orgs with strict RBAC enforced on the backend.
 */

import {randomInt} from 'node:crypto'
import {db} from '../supabase'
import {withTransaction} from '../billing/ledger'
import {getSessionFromRequest} from '../auth/session'
import {hasFeature} from '../entitlements'
import {currentAccount} from '../period'
import {
  changeMemberRoleSafe,
  generateInvitationToken,
  hasOrgPermission,
  hashInvitationToken,
  recordPermissionAudit,
  type OrgRole
} from './rbac'
import {MemoryValidationError, validateMemoryRuleText} from '../intelligence/memory'

const VALID_ROLES = new Set<OrgRole>(['owner', 'admin', 'maintainer', 'developer', 'viewer', 'billing_admin'])
const VALID_STANDARD_CATEGORIES = new Set([
  'convention', 'architecture', 'library', 'business', 'security', 'mistake', 'testing', 'pattern'
])

class OrgRouteError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function registerTeamRoutes(router: any): void {
  router.post('/teams/orgs', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    res.setHeader('Cache-Control', 'no-store')
    const {action} = req.body || {}

    try {
      if (action === 'list') {
        const rows = (
          await db.query(
            `SELECT o.org_id, o.org_login, o.display_name, o.plan, o.seat_limit,
                    o.monthly_grand_total, o.status, m.role
             FROM public.org_memberships m
             JOIN public.organizations o ON o.org_id = m.org_id
             WHERE m.github_id = $1 AND m.status = 'active' AND o.status = 'active'
             ORDER BY o.display_name ASC`,
            [session.githubId]
          )
        ).rows
        return res.json({organizations: rows})
      }

      if (action === 'create') {
        const displayName = String(req.body.displayName || '').trim().slice(0, 80)
        if (displayName.length < 2) {
          return res.status(400).json({error: 'Organization name must be at least 2 characters.'})
        }
        const acct = await currentAccount(session.githubId)
        const userPlan = String(acct?.plan || 'free')
        if (!hasFeature(userPlan, 'organizations')) {
          return res.status(403).json({error: 'Organizations require a Team plan.'})
        }
        const rawSlug = String(req.body.orgLogin || displayName)
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48)
        const orgLogin = `${rawSlug || 'team'}-${randomInt(1000, 9999)}`
        const created = await withTransaction(async client => {
          // Allocate a safe JS-integer synthetic ID outside GitHub's typical org ID space
          const orgId = 9_000_000_000_000 + randomInt(1, 99_999_999)
          const ins = await client.query(
            `INSERT INTO public.organizations(
               org_id, installation_id, org_login, display_name, plan,
               subscription_id, subscription_provider, subscription_status,
               seat_limit, status
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 10, 'active')
             RETURNING org_id, org_login, display_name, plan, seat_limit, monthly_grand_total, status`,
            [
              orgId,
              acct?.github_installation_id ? Number(acct.github_installation_id) : null,
              orgLogin,
              displayName,
              userPlan,
              acct?.subscription_id || null,
              acct?.subscription_provider || null,
              acct?.subscription_status || 'active'
            ]
          )
          await client.query(
            `INSERT INTO public.org_memberships(org_id, github_id, username, role, status, invited_by_id)
             VALUES ($1, $2, $3, 'owner', 'active', $2)`,
            [orgId, session.githubId, session.username]
          )
          await client.query(
            `INSERT INTO public.org_permission_audit(org_id, actor_id, actor_login, target_github_id, action, detail)
             VALUES ($1, $2, $3, $2, 'org_created', $4::jsonb)`,
            [orgId, session.githubId, session.username, JSON.stringify({displayName, orgLogin})]
          )
          return {...ins.rows[0], role: 'owner'}
        })
        return res.status(201).json({organization: created})
      }

      if (action === 'accept-invite') {
        const token = String(req.body.token || '')
        if (token.length < 16) return res.status(400).json({error: 'Invalid invitation token.'})
        const hash = hashInvitationToken(token)
        const accepted = await withTransaction(async client => {
          const invRes = await client.query(
            `SELECT * FROM public.org_invitations
             WHERE token_hash = $1 AND status = 'pending' AND expires_at > now()
             FOR UPDATE`,
            [hash]
          )
          const inv = invRes.rows[0]
          if (!inv) throw new OrgRouteError(404, 'Invitation not found or expired.')
          if (String(inv.github_login).toLowerCase() !== session.username.toLowerCase()) {
            throw new OrgRouteError(403, 'This invitation belongs to a different GitHub user.')
          }
          const orgLock = await client.query(
            `SELECT seat_limit, status FROM public.organizations WHERE org_id = $1 FOR UPDATE`,
            [inv.org_id]
          )
          const orgRow = orgLock.rows[0]
          if (!orgRow || orgRow.status !== 'active') {
            throw new OrgRouteError(404, 'Organization is not active.')
          }
          const seatCountRes = await client.query(
            `SELECT count(*)::int AS active_seats FROM public.org_memberships WHERE org_id = $1 AND status = 'active'`,
            [inv.org_id]
          )
          const activeSeats = Number(seatCountRes.rows[0]?.active_seats ?? 0)
          if (activeSeats >= Number(orgRow.seat_limit)) {
            throw new OrgRouteError(409, 'Organization seat limit reached.')
          }
          const updInv = await client.query(
            `UPDATE public.org_invitations SET status = 'accepted'
             WHERE id = $1 AND status = 'pending' AND expires_at > now()
             RETURNING id`,
            [inv.id]
          )
          if (!updInv.rows.length) {
            throw new OrgRouteError(409, 'Invitation was already used or expired.')
          }
          await client.query(
            `INSERT INTO public.org_memberships(org_id, github_id, username, role, status, invited_by_id)
             VALUES ($1,$2,$3,$4,'active',$5)
             ON CONFLICT (org_id, github_id) DO UPDATE SET role = EXCLUDED.role, status = 'active', updated_at = now()`,
            [inv.org_id, session.githubId, session.username, inv.role, inv.invited_by_id]
          )
          await client.query(
            `INSERT INTO public.org_permission_audit(org_id, actor_id, actor_login, target_github_id, action, detail)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
            [
              Number(inv.org_id), session.githubId, session.username, session.githubId,
              'invite_accepted', JSON.stringify({role: inv.role})
            ]
          )
          return {orgId: inv.org_id, role: inv.role}
        })
        return res.json({accepted: true, orgId: accepted.orgId, role: accepted.role})
      }

      const orgId = Number(req.body.orgId)
      if (!Number.isSafeInteger(orgId) || orgId <= 0) {
        return res.status(400).json({error: 'Valid orgId is required.'})
      }
      const memberRes = await db.query(
        `SELECT role FROM public.org_memberships WHERE org_id = $1 AND github_id = $2 AND status = 'active'`,
        [orgId, session.githubId]
      )
      const myRole = memberRes.rows[0]?.role as OrgRole | undefined
      if (!myRole) return res.status(403).json({error: 'Active organization membership required.'})

      if (action === 'members') {
        if (!hasOrgPermission(myRole, 'org:read')) return res.sendStatus(403)
        const members = (
          await db.query(
            `SELECT github_id, username, role, status, joined_at FROM public.org_memberships
             WHERE org_id = $1 AND status = 'active' ORDER BY role, username`,
            [orgId]
          )
        ).rows
        return res.json({members, myRole})
      }

      if (action === 'invite') {
        if (!hasOrgPermission(myRole, 'members:invite')) return res.status(403).json({error: 'Insufficient permissions to invite members.'})
        const login = String(req.body.githubLogin || '').trim()
        const role = String(req.body.role || 'developer') as OrgRole
        if (!login || !VALID_ROLES.has(role) || role === 'owner') {
          return res.status(400).json({error: 'Invalid invitation target or role.'})
        }
        const {raw, hash} = generateInvitationToken()
        const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString()
        await db.query(
          `INSERT INTO public.org_invitations(org_id, github_login, role, token_hash, invited_by_id, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [orgId, login, role, hash, session.githubId, expiresAt]
        )
        await recordPermissionAudit({
          orgId, actorId: session.githubId, actorLogin: session.username, action: 'invite_created',
          detail: {githubLogin: login, role}
        })
        return res.json({
          invited: true,
          githubLogin: login,
          role,
          expiresAt,
          inviteToken: raw,
          tokenPreview: raw.slice(0, 6) + '…'
        })
      }

      if (action === 'change-role' || action === 'remove-member') {
        const perm = action === 'change-role' ? 'members:change_role' : 'members:remove'
        if (!hasOrgPermission(myRole, perm)) return res.status(403).json({error: 'Insufficient permissions.'})
        const targetId = Number(req.body.targetGithubId)
        const newRole = action === 'remove-member' ? 'removed' : (String(req.body.role) as OrgRole)
        if (!Number.isSafeInteger(targetId) || targetId <= 0 || (newRole !== 'removed' && !VALID_ROLES.has(newRole))) {
          return res.status(400).json({error: 'Invalid member update request.'})
        }
        // Only an owner may assign the owner role or modify/remove an existing owner
        if (newRole === 'owner' && myRole !== 'owner') {
          return res.status(403).json({error: 'Only an organization owner can assign the owner role.'})
        }
        if (myRole !== 'owner') {
          const targetCheck = await db.query(
            `SELECT role FROM public.org_memberships WHERE org_id = $1 AND github_id = $2 AND status = 'active'`,
            [orgId, targetId]
          )
          if (targetCheck.rows[0]?.role === 'owner') {
            return res.status(403).json({error: 'Only an organization owner can modify or remove another owner.'})
          }
        }
        await changeMemberRoleSafe({
          orgId, targetGithubId: targetId, newRole, actorId: session.githubId, actorLogin: session.username
        })
        return res.json({updated: true})
      }

      if (action === 'list-standards') {
        if (!hasOrgPermission(myRole, 'standards:read')) return res.sendStatus(403)
        const standards = (
          await db.query(
            `SELECT id, repository_id, category, rule_text, priority_level, version, status, updated_at
             FROM public.org_standards WHERE org_id = $1 ORDER BY priority_level ASC, updated_at DESC`,
            [orgId]
          )
        ).rows
        return res.json({standards})
      }

      if (action === 'add-standard') {
        if (!hasOrgPermission(myRole, 'standards:write')) return res.status(403).json({error: 'Insufficient permissions to edit standards.'})
        let ruleText: string
        try {
          ruleText = validateMemoryRuleText(String(req.body.ruleText || ''))
        } catch (err: any) {
          if (err instanceof MemoryValidationError) {
            return res.status(400).json({error: err.message})
          }
          throw err
        }
        const rawCategory = String(req.body.category || 'convention').toLowerCase()
        const category = VALID_STANDARD_CATEGORIES.has(rawCategory) ? rawCategory : 'convention'
        const rawRepoId = req.body.repositoryId
        const repositoryId =
          rawRepoId !== undefined && rawRepoId !== null && rawRepoId !== ''
            ? Number(rawRepoId)
            : null
        if (repositoryId !== null && (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)) {
          return res.status(400).json({error: 'Invalid repositoryId.'})
        }
        const {rows} = await db.query(
          `INSERT INTO public.org_standards(org_id, repository_id, category, rule_text, approved_by_id, history)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,
          [
            orgId, repositoryId, category,
            ruleText, session.githubId,
            JSON.stringify([{action: 'created', actorId: session.githubId, at: new Date().toISOString()}])
          ]
        )
        return res.json({standard: rows[0]})
      }

      if (action === 'analytics') {
        if (!hasOrgPermission(myRole, 'analytics:view')) return res.status(403).json({error: 'Insufficient permissions to view analytics.'})
        const org = (
          await db.query(`SELECT plan, seat_limit, monthly_grand_total FROM public.organizations WHERE org_id = $1`, [orgId])
        ).rows[0]
        const memberCount = (
          await db.query(`SELECT count(*)::int AS c FROM public.org_memberships WHERE org_id = $1 AND status = 'active'`, [orgId])
        ).rows[0]?.c ?? 0
        const standardsCount = (
          await db.query(`SELECT count(*)::int AS c FROM public.org_standards WHERE org_id = $1 AND status = 'active'`, [orgId])
        ).rows[0]?.c ?? 0
        const recentAudit = (
          await db.query(
            `SELECT action, actor_login, created_at FROM public.org_permission_audit WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`,
            [orgId]
          )
        ).rows
        return res.json({
          analytics: {
            plan: org?.plan,
            activeSeats: memberCount,
            seatLimit: org?.seat_limit,
            sharedOperationsMonthly: org?.monthly_grand_total ?? 0,
            activeStandards: standardsCount,
            recentPermissionEvents: recentAudit
          }
        })
      }

      return res.status(400).json({error: 'Invalid organization action.'})
    } catch (err: any) {
      if (err instanceof OrgRouteError) {
        return res.status(err.status).json({error: err.message})
      }
      const msg = typeof err?.message === 'string' ? err.message : ''
      if (
        msg === 'Active organization member not found.' ||
        msg.startsWith('Cannot remove or demote the last active organization owner')
      ) {
        return res.status(409).json({error: msg})
      }
      return res.status(500).json({error: 'Organization request failed. Please retry.'})
    }
  })
}
