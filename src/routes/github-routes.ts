/**
 * PRIX Hardened GitHub User Routes
 *
 * Every route requires a valid signed session cookie (`prix_session`)
 * and verifies installation/repo ownership against GitHub API before mutating DB.
 */

import {db} from '../supabase'
import {canAccessSelectedRepo} from '../eligibility'
import {ConfigError,configSource,parseConfig,template} from '../prix-config'
import {createHash} from 'node:crypto'
import {createAppOctokit, createInstallationOctokit} from '../mount'
import {decryptSecretCookie, getSessionFromRequest, parseCookies} from '../auth/session'
import {FREE_MAX_REPOS} from '../billing/constants'
import {GH_TOKEN_COOKIE_NAME} from './auth'

const REPO_NAME_REGEX = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/

function getGhToken(req: any): string | null {
  const cookies = parseCookies(req.headers?.cookie)
  return decryptSecretCookie(cookies[GH_TOKEN_COOKIE_NAME])
}

function hasAppCredentials(): boolean {
  return Boolean(process.env.APP_ID && process.env.PRIVATE_KEY)
}

export async function githubPages(token: string, path: string, key?: string): Promise<any[]> {
  const items = new Map<number, any>()
  for (let page = 1; page <= 1000; page++) {
    const res = await fetch(
      'https://api.github.com/' + path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
      {
        headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json'},
        signal: AbortSignal.timeout(10000)
      }
    )
    if (!res.ok) throw Object.assign(new Error('GitHub unavailable'), {status: res.status})
    const json: any = await res.json()
    const batch = key ? json?.[key] : json
    if (!Array.isArray(batch)) throw new Error('Invalid GitHub response')
    for (const item of batch) items.set(item.id, item)
    if (batch.length < 100) return Array.from(items.values())
  }
  throw new Error('GitHub result limit exceeded')
}
function fetchUserInstallations(token: string) {
  return githubPages(token, 'user/installations', 'installations')
}

function getAppSlug(): string {
  return process.env.GITHUB_APP_NAME || 'prix-ai-automation'
}

function getInstallUrl(installationId: number | null, appSlug: string): string {
  return installationId
    ? `https://github.com/settings/installations/${installationId}`
    : `https://github.com/apps/${appSlug}/installations/new`
}

/**
 * Discovers the user's PRIX GitHub App installation ID.
 * Uses the GitHub App JWT when APP_ID/PRIVATE_KEY are configured (works with
 * classic OAuth App user tokens, unlike GET /user/installations which returns 403).
 */
async function discoverAndSaveInstallation(
  ghToken: string,
  githubId: number,
  username?: string
): Promise<number | null> {
  let id: number | null = null

  if (hasAppCredentials()) {
    try {
      const appOctokit = await createAppOctokit()
      if (username) {
        try {
          const userInst = await appOctokit.request('GET /users/{username}/installation', {username})
          if (
            userInst?.data?.id &&
            !userInst.data.suspended_at &&
            Number(userInst.data.account?.id) === githubId
          ) {
            id = Number(userInst.data.id)
          }
        } catch (err: any) {
          if (err?.status !== 404) {
            // Fall through to full installations lookup
          }
        }
      }
    } catch {
      // Fall back to user token check below
    }
  }

  if (!id && ghToken) {
    const appSlug = getAppSlug().toLowerCase()
    const installations = await fetchUserInstallations(ghToken)
    const match = installations.find(
      i =>
        String(i?.app_slug || '').toLowerCase() === appSlug &&
        !i.suspended_at &&
        Number(i?.account?.id) === githubId
    )
    if (match?.id) id = Number(match.id)
  }

  if (!id) return null

  await db.query(
    `UPDATE users SET github_installation_id = $1, installation_status = 'connected', updated_at = NOW()
     WHERE github_id = $2`,
    [id, githubId]
  )
  return id
}

/**
 * Verifies that `installationId` belongs to the authenticated user.
 * Prefers App JWT check (works with classic OAuth App tokens).
 */
async function userOwnsInstallation(
  ghToken: string,
  installationId: number,
  githubId: number
): Promise<boolean> {
  if (hasAppCredentials()) {
    try {
      const appOctokit = await createAppOctokit()
      const inst = await appOctokit.request('GET /app/installations/{installation_id}', {
        installation_id: installationId
      })
      const accountId = Number(inst?.data?.account?.id)
      if (accountId === githubId && !inst.data.suspended_at) return true
      // Verify stored account ownership strictly (prevents saving an org installation as a user's personal one)
      return false
    } catch {
      // Fall through to legacy check
    }
  }

  const installations = await fetchUserInstallations(ghToken)
  return installations.some(
    i =>
      Number(i.id) === installationId &&
      Number(i.account?.id) === githubId &&
      !i.suspended_at &&
      i.app_slug === getAppSlug()
  )
}

async function fetchInstallationRepos(
  ghToken: string,
  installationId: number
): Promise<{ok: boolean; status: number; repos: any[]}> {
  // Prefer Installation Access Token via APP_ID + PRIVATE_KEY (works with classic OAuth App tokens)
  if (hasAppCredentials()) {
    try {
      const {octokit} = await createInstallationOctokit(installationId)
      const repos: any[] = []
      let page = 1
      while (true) {
        const response = await octokit.request('GET /installation/repositories', {
          per_page: 100,
          page
        })
        const batch = Array.isArray(response?.data?.repositories) ? response.data.repositories : []
        repos.push(...batch)
        if (batch.length < 100) break
        page++
      }
      return {ok: true, status: 200, repos}
    } catch (err: any) {
      const status = Number(err?.status || 500)
      if (status === 404 || status === 403 || status === 401) {
        return {ok: false, status, repos: []}
      }
    }
  }

  return {
    ok: true,
    status: 200,
    repos: await githubPages(
      ghToken,
      'user/installations/' + installationId + '/repositories',
      'repositories'
    )
  }
}

export function registerGithubRoutes(router: any, logger: {error: (msg: string) => void}): void {
  router.post('/github/config', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    const token = getGhToken(req)
    if (!session || !token) return res.status(401).json({error: 'Sign in with GitHub again.'})
    const {repo, repositoryId, action, text, baseSha} = req.body || {}
    if (
      typeof repo !== 'string' ||
      !REPO_NAME_REGEX.test(repo) ||
      repo.split('/').some(s => s === '.' || s === '..') ||
      !Number.isSafeInteger(repositoryId) ||
      !['read', 'validate', 'propose'].includes(action) ||
      (action !== 'read' && typeof text !== 'string')
    )
      return res.status(400).json({error: 'Invalid configuration request.'})
    try {
      const id = Number(
        (
          await db.query('SELECT github_installation_id FROM users WHERE github_id=$1', [
            session.githubId
          ])
        ).rows[0]?.github_installation_id
      )
      if (!id || !(await userOwnsInstallation(token, id, session.githubId)))
        return res.status(403).json({error: 'Reconnect the installation.'})
      const {octokit: api} = await createInstallationOctokit(id)
      const [owner, name] = repo.split('/')
      const target = {owner, repo: name}
      const {data: r} = await api.repos.get(target)
      if (
        r.id !== repositoryId ||
        r.full_name !== repo ||
        r.owner.id !== session.githubId ||
        typeof r.private !== 'boolean' ||
        !(await canAccessSelectedRepo(r, id))
      )
        return res.status(403).json({error: 'Select an eligible personal repository.'})
      const base = r.default_branch
      let commit: any
      try {
        commit = (await api.repos.getCommit({...target, ref: base, per_page: 1})).data
      } catch (commitErr: any) {
        const isEmpty =
          commitErr?.status === 409 &&
          /empty/i.test(String(commitErr?.message || ''))
        if (!isEmpty) throw commitErr
        if (action === 'read') {
          return res.json({
            text: template,
            exists: false,
            empty: true,
            baseSha: '',
            config: parseConfig(template),
            warning:
              'This repository has no commits yet. Add an initial commit (like a README) on GitHub before opening a .prix.yml draft PR.'
          })
        }
        if (action === 'validate') {
          return res.json({
            config: parseConfig(text),
            empty: true,
            warning: 'Valid YAML. Add an initial commit on GitHub before opening a draft PR.'
          })
        }
        return res.status(409).json({
          error: 'This repository has no commits yet. Add an initial commit before proposing .prix.yml.'
        })
      }
      const source = await configSource(api, target, commit.sha)
      if (action === 'read') {
        try {
          return res.json({...source, baseSha: commit.sha, config: parseConfig(source.text)})
        } catch (e) {
          if (e instanceof ConfigError)
            return res.json({...source, baseSha: commit.sha, warning: e.message})
          throw e
        }
      }
      const config = parseConfig(text)
      if (action === 'validate') return res.json({config})
      if (baseSha !== commit.sha)
        return res.status(409).json({error: 'Default branch changed. Reload settings.'})
      if (source.exists && source.text === text)
        return res.status(409).json({error: 'The configuration is unchanged.'})
      const branch =
        'prix/config-' +
        createHash('sha256')
          .update(commit.sha + text)
          .digest('hex')
          .slice(0, 16)
      const existing = async () =>
        (await api.pulls.list({...target, head: owner + ':' + branch, base, state: 'open'}))
          .data[0]
      const old = await existing()
      if (old) return res.json({url: old.html_url})
      const tree = await api.git.createTree({
        ...target,
        base_tree: commit.commit.tree.sha,
        tree: [{path: '.prix.yml', mode: '100644', type: 'blob', content: text}]
      })
      const next = await api.git.createCommit({
        ...target,
        message: 'Configure PRIX repository settings',
        tree: tree.data.sha,
        parents: [commit.sha]
      })
      if (!(await canAccessSelectedRepo(r, id)))
        return res.status(403).json({error: 'Repository access changed.'})
      try {
        await api.git.createRef({...target, ref: 'refs/heads/' + branch, sha: next.data.sha})
      } catch (e: any) {
        if (e.status !== 422) throw e
        const ref = await api.git.getRef({...target, ref: 'heads/' + branch})
        const prior = await api.git.getCommit({...target, commit_sha: ref.data.object.sha})
        if (
          prior.data.tree.sha !== tree.data.sha ||
          prior.data.parents.length !== 1 ||
          prior.data.parents[0].sha !== commit.sha
        )
          throw e
      }
      const created = await api.pulls.create({
        ...target,
        title: 'Configure PRIX repository settings',
        head: branch,
        base,
        draft: true,
        body: 'Review .prix.yml before merging. Settings take effect on the base branch.'
      })
      return res.json({url: created.data.html_url})
    } catch (e: any) {
      if (e instanceof ConfigError && action === 'validate')
        return res.json({valid: false, warning: e.message})
      if (e instanceof ConfigError) return res.status(400).json({error: e.message})
      logger.error(`GitHub config error: ${e?.status || ''} ${e?.message || 'unknown'}`)
      return res
        .status(502)
        .json({
          error: 'GitHub could not process repository settings. Check installation permissions.'
        })
    }
  })
  // POST /api/github/repos — auto-discovers installation and tags each repo with `appInstalled`
  router.post('/github/repos', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    const ghToken = getGhToken(req)
    if (!ghToken) return res.status(401).json({error: 'GitHub session expired. Please sign in again.'})

    try {
      const appSlug = getAppSlug()
      const userRes = await db.query(
        'SELECT github_installation_id, installation_status, selected_repos FROM users WHERE github_id = $1',
        [session.githubId]
      )
      let installationId: number | null = userRes.rows[0]?.github_installation_id
        ? Number(userRes.rows[0].github_installation_id)
        : null
      let installationStatus: string = userRes.rows[0]?.installation_status || 'disconnected'
      const selectedRepos: string[] = Array.isArray(userRes.rows[0]?.selected_repos)
        ? userRes.rows[0].selected_repos
        : []

      // Verify a previously stored installation actually belongs to this user's account
      if (installationId) {
        const ownsStored = await userOwnsInstallation(ghToken, installationId, session.githubId)
        if (!ownsStored) {
          installationId = null
          installationStatus = 'disconnected'
          await db.query(
            `UPDATE users SET github_installation_id = NULL, installation_status = 'disconnected', updated_at = NOW()
             WHERE github_id = $1`,
            [session.githubId]
          )
        }
      }

      // Auto-discover the user's GitHub App installation so no manual "Check" click is required
      if (!installationId || installationStatus !== 'connected') {
        const discovered = await discoverAndSaveInstallation(ghToken, session.githubId, session.username)
        if (discovered) {
          installationId = discovered
          installationStatus = 'connected'
        }
      }

      let installedRepos: any[] = []
      if (installationId) {
        const instResult = await fetchInstallationRepos(ghToken, installationId)
        if (instResult.ok) {
          installedRepos = instResult.repos
          if (installationStatus !== 'connected') {
            installationStatus = 'connected'
            await db.query(
              `UPDATE users SET installation_status = 'connected', updated_at = NOW() WHERE github_id = $1`,
              [session.githubId]
            )
          }
        } else {
          return res.status(503).json({error: 'GitHub temporarily unavailable'})
        }
      }

      const installedSet = new Set(installedRepos.map(r => r.full_name))

      const userRepos = (await githubPages(ghToken, 'user/repos?sort=updated&affiliation=owner')).filter(
        r => Number(r.owner?.id) === session.githubId
      )

      // Merge installation repos + user repos (deduped) so repos missing the app can display a warning
      const merged = new Map<string, any>()
      for (const r of installedRepos) {
        if (r?.full_name) merged.set(String(r.id), r)
      }
      for (const r of userRepos) {
        if (r?.full_name && !merged.has(String(r.id))) merged.set(String(r.id), r)
      }

      const formatted = Array.from(merged.values()).map(r => ({
        id: r.id,
        name: r.name,
        full_name: r.full_name,
        private: Boolean(r.private),
        updated_at: r.updated_at,
        default_branch: r.default_branch,
        html_url: r.html_url,
        selected: selectedRepos.includes(r.full_name),
        appInstalled: installedSet.has(r.full_name)
      }))

      return res.json({
        repos: formatted,
        selectedRepos,
        installationId,
        installationStatus,
        appSlug,
        installUrl: getInstallUrl(installationId, appSlug)
      })
    } catch (err: any) {
      if (err.status === 401) return res.status(401).json({error: 'Sign in again'})
      logger.error('GitHub repository lookup failed')
      return res.status(500).json({error: 'Failed to load repositories'})
    }
  })

  // POST /api/github/discover-installation — locates the user's GitHub App installation
  router.post('/github/discover-installation', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    const ghToken = getGhToken(req)
    if (!ghToken) return res.status(401).json({error: 'GitHub session expired'})

    try {
      const id = await discoverAndSaveInstallation(ghToken, session.githubId, session.username)
      if (!id) {
        return res.json({found: false, installationId: null})
      }
      return res.json({found: true, installationId: id})
    } catch (err: any) {
      logger.error(`Discover Installation Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to discover installation'})
    }
  })

  // GET /api/github/validate-installation — verifies stored installation is still valid
  router.get('/github/validate-installation', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const userRes = await db.query(
        'SELECT github_installation_id, selected_repos FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const installationId = userRes.rows[0]?.github_installation_id
      if (!installationId) {
        return res.json({valid: false, status: 'disconnected'})
      }

      try {
        const token = getGhToken(req)
        if (!token || !(await userOwnsInstallation(token, Number(installationId), session.githubId)))
          return res.status(403).json({error: 'Invalid installation'})
        const result = await fetchInstallationRepos(token, Number(installationId))
        if (!result.ok) return res.status(503).json({error: 'Retry later'})
        const accessible = result.repos.map(r => r.full_name)
        if (accessible.length === 0) {
          return res.json({valid: true, status: 'empty', accessibleRepos: []})
        }
        return res.json({valid: true, status: 'connected', accessibleRepos: accessible})
      } catch (apiErr: any) {
        return res.status(503).json({error: 'Retry later'})
      }
    } catch (err: any) {
      logger.error(`Validate Installation Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to validate installation'})
    }
  })

  // POST /api/github/select-repo — enforces Free repo cap + verifies ownership
  router.post('/github/select-repo', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})

    try {
      const {repo, action, repositoryId} = req.body || {}
      if (
        !repo ||
        typeof repo !== 'string' ||
        !REPO_NAME_REGEX.test(repo) ||
        !['add', 'remove'].includes(action)
      ) {
        return res.status(400).json({error: 'Invalid repo or action'})
      }

      const userRes = await db.query(
        `SELECT CASE WHEN plan_expires_at<=now() THEN 'free' ELSE plan END AS plan, selected_repos, github_installation_id FROM users WHERE github_id = $1`,
        [session.githubId]
      )
      if (userRes.rowCount === 0) {
        return res.status(404).json({error: 'User not found'})
      }

      const row = userRes.rows[0]
      const plan = row.plan || 'free'
      const currentRepos: string[] = Array.isArray(row.selected_repos) ? row.selected_repos : []
      const installationId = row.github_installation_id ? Number(row.github_installation_id) : null

      if (action === 'add') {
        if (!currentRepos.includes(repo) && plan === 'free' && currentRepos.length >= FREE_MAX_REPOS) {
          return res.status(403).json({
            error: `Free plan supports up to ${FREE_MAX_REPOS} repositories. Upgrade to Starter or Pro for unlimited repositories.`,
            code: 'repo_limit_reached',
            limit: FREE_MAX_REPOS,
            plan
          })
        }
      }

      // Verify ownership and GitHub App repository access when adding a repo
      if (action === 'add') {
        const ghToken = getGhToken(req)
        const appSlug = getAppSlug()
        if (!installationId) {
          return res.status(409).json({
            error: 'Install the PRIX GitHub App on this repository before enabling it.',
            code: 'app_not_installed',
            installUrl: getInstallUrl(null, appSlug)
          })
        }
        if (!ghToken) {
          return res.status(401).json({error: 'GitHub session expired. Please sign in again.'})
        }
        const ownsInstallation = await userOwnsInstallation(ghToken, installationId, session.githubId)
        if (!ownsInstallation) {
          return res.status(403).json({error: 'Installation does not belong to authenticated user.'})
        }
        const instResult = await fetchInstallationRepos(ghToken, installationId)
        if (!instResult.ok) return res.status(503).json({error: 'GitHub unavailable'})
        const target = instResult.repos.find(r => r.full_name === repo)
        if (
          target &&
          (typeof target.private !== 'boolean' ||
            Number(target.owner?.id) !== session.githubId ||
            (repositoryId && Number(repositoryId) !== Number(target.id)))
        )
          return res.status(409).json({error: 'Repository changed'})
        if (target?.private && ['free', 'starter'].includes(plan))
          return res.status(403).json({
            error: 'Private repositories require Pro or higher.',
            code: 'private_repo_restricted',
            requiredPlan: 'pro',
            plan
          })
        if (!target) {
          return res.status(409).json({
            error: `PRIX GitHub App does not have access to ${repo} yet.`,
            code: 'app_not_installed',
            installUrl: getInstallUrl(installationId, appSlug)
          })
        }
      }
      // Removal changes only this signed-in user's saved preferences. A revoked installation
      // must never prevent the owner from freeing a slot.
      const nextRepos =
        action === 'add'
          ? Array.from(new Set([...currentRepos, repo]))
          : currentRepos.filter(r => r !== repo)

      const saved = await db.query(
        `UPDATE users SET selected_repos=$1::jsonb,updated_at=now() WHERE github_id=$2
          AND selected_repos=$3::jsonb AND github_installation_id IS NOT DISTINCT FROM $4 AND (CASE WHEN plan_expires_at<=now() THEN 'free' ELSE plan END)=$5 RETURNING github_id`,
        [JSON.stringify(nextRepos), session.githubId, JSON.stringify(currentRepos), installationId, plan]
      )
      if (!saved.rowCount) return res.status(409).json({error: 'Selection changed. Refresh and retry.'})

      return res.json({success: true, selectedRepos: nextRepos})
    } catch (err: any) {
      logger.error(`Select Repo Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to update selected repositories'})
    }
  })
}
