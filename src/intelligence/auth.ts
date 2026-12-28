/**
 * Shared authorization & revision verification helper for Phase 3–5 intelligence modules.
 *
 * Ensures every repository read/write verifies:
 *   1. Active authenticated personal installation (or authorized org membership in Phase 6).
 *   2. Selected repository eligibility and private-repo tier.
 *   3. Exact repository ID and full name match against GitHub.
 *   4. Optional collaborator permission level (write / maintain / admin) for mutations.
 */

import {db} from '../supabase'
import {currentAccount} from '../period'
import {createInstallationOctokit} from '../mount'
import {getCapabilitiesForPlan, hasFeature, normalizePlan, type FeatureKey} from '../entitlements'
import {readConfig, type PrixConfig} from '../prix-config'

export const REPO_FULL_NAME_RE = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/
export const SHA_RE = /^[a-f0-9]{40}$/i

export class IntelligenceAuthError extends Error {
  status: number
  code?: string
  constructor(message: string, status = 403, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export interface AuthorizedRepoContext {
  githubId: number
  installationId: number
  repositoryId: number
  repoFullName: string
  owner: string
  repo: string
  isPrivate: boolean
  defaultBranch: string
  commitSha: string
  plan: string
  api: any
  config: PrixConfig
}

export function isValidRepoName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    REPO_FULL_NAME_RE.test(name) &&
    !name.split('/').some(seg => seg === '.' || seg === '..')
  )
}

export async function authorizeUserRepo(
  githubId: number,
  repoFullName: string,
  repositoryId: number,
  requiredFeature?: FeatureKey
): Promise<AuthorizedRepoContext> {
  if (!isValidRepoName(repoFullName) || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    throw new IntelligenceAuthError('Invalid repository identifier.', 400)
  }

  const account = await currentAccount(githubId)
  if (!account || account.installation_status !== 'connected' || !account.github_installation_id) {
    throw new IntelligenceAuthError('Reconnect your GitHub App installation.', 403)
  }

  const plan = normalizePlan(account.plan)
  const selectedRepos: string[] = Array.isArray(account.selected_repos) ? account.selected_repos : []
  const allowedRepos = plan === 'free' ? selectedRepos.slice(0, 5) : selectedRepos
  if (!allowedRepos.includes(repoFullName)) {
    throw new IntelligenceAuthError(`Repository '${repoFullName}' is not selected or inactive on your plan.`, 403)
  }

  if (requiredFeature && !hasFeature(plan, requiredFeature)) {
    const caps = getCapabilitiesForPlan(plan)
    throw new IntelligenceAuthError(
      `This feature is not available on your ${caps.displayName} plan. Upgrade to unlock it.`,
      403
    )
  }

  const installationId = Number(account.github_installation_id)
  const {octokit: api} = await createInstallationOctokit(installationId)
  const [owner, repo] = repoFullName.split('/')
  const {data: r} = await api.repos.get({owner, repo})

  if (
    Number(r.id) !== repositoryId ||
    r.full_name !== repoFullName ||
    typeof r.private !== 'boolean'
  ) {
    throw new IntelligenceAuthError('Repository metadata changed. Refresh and retry.', 409)
  }

  // Personal installation ownership check (Phase 6 extends this to authorized org memberships)
  if (r.owner?.type === 'User' && Number(r.owner?.id) !== githubId) {
    throw new IntelligenceAuthError('You do not own this personal repository.', 403)
  }
  if (r.owner?.type === 'Organization') {
    const orgMember = await db.query(
      `SELECT role FROM org_memberships WHERE org_id = $1 AND github_id = $2 AND status = 'active'`,
      [Number(r.owner.id), githubId]
    ).catch(() => ({rows: []}))
    if (!orgMember.rows.length) {
      throw new IntelligenceAuthError('Active organization membership required.', 403)
    }
  }

  if (r.private && !getCapabilitiesForPlan(plan).privateRepos) {
    throw new IntelligenceAuthError(
      'Private repositories require Pro or higher.',
      403,
      'private_repo_restricted'
    )
  }

  const defaultBranch = String(r.default_branch || 'main')
  const {data: commit} = await api.repos.getCommit({owner, repo, ref: defaultBranch, per_page: 1})
  const commitSha = String(commit.sha)

  let config: PrixConfig
  try {
    const loaded = await readConfig(api, {owner, repo}, commitSha)
    config = loaded.config
  } catch {
    config = (await import('../prix-config')).parseConfig('')
  }

  return {
    githubId,
    installationId,
    repositoryId: Number(r.id),
    repoFullName: r.full_name,
    owner,
    repo,
    isPrivate: Boolean(r.private),
    defaultBranch,
    commitSha,
    plan,
    api,
    config
  }
}

export async function verifyCollaboratorWriteAccess(
  api: any,
  owner: string,
  repo: string,
  username: string,
  userId?: number
): Promise<boolean> {
  try {
    const {data} = await api.repos.getCollaboratorPermissionLevel({owner, repo, username})
    if (userId !== undefined && Number(data.user?.id) !== userId) return false
    return ['admin', 'maintain', 'write'].includes(data.permission)
  } catch {
    return false
  }
}

export async function verifyCollaboratorAdminAccess(
  api: any,
  owner: string,
  repo: string,
  username: string,
  userId?: number
): Promise<boolean> {
  try {
    const {data} = await api.repos.getCollaboratorPermissionLevel({owner, repo, username})
    if (userId !== undefined && Number(data.user?.id) !== userId) return false
    return ['admin', 'maintain'].includes(data.permission)
  } catch {
    return false
  }
}
