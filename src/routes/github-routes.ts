/**
 * PRIX Hardened GitHub User Routes
 *
 * Every route requires a valid signed session cookie (`prix_session`)
 * and verifies installation/repo ownership against GitHub API before mutating DB.
 */

import {db} from '../supabase'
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

async function fetchUserInstallations(ghToken: string): Promise<any[]> {
  const res = await fetch('https://api.github.com/user/installations?per_page=100', {
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: 'application/vnd.github+json'
    }
  })
  if (!res.ok) return []
  const data: any = await res.json()
  return Array.isArray(data?.installations) ? data.installations : []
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
          if (userInst?.data?.id && (!userInst.data.account?.id || Number(userInst.data.account.id) === githubId)) {
            id = Number(userInst.data.id)
          }
        } catch (err: any) {
          if (err?.status !== 404) {
            // Fall through to full installations lookup
          }
        }
      }

      if (!id) {
        const listRes = await appOctokit.request('GET /app/installations', {per_page: 100})
        const installations = Array.isArray(listRes?.data) ? listRes.data : []
        const match = installations.find((i: any) => Number(i?.account?.id) === githubId)
        if (match?.id) id = Number(match.id)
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
      if (accountId === githubId) return true
      // Verify stored account ownership strictly (prevents saving an org installation as a user's personal one)
      return false
    } catch {
      // Fall through to legacy check
    }
  }

  const installations = await fetchUserInstallations(ghToken)
  return installations.some(i => Number(i.id) === installationId)
}

async function fetchInstallationRepos(ghToken: string, installationId: number): Promise<{ok: boolean; status: number; repos: any[]}> {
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

  const res = await fetch(
    `https://api.github.com/user/installations/${installationId}/repositories?per_page=100`,
    {
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: 'application/vnd.github+json'
      }
    }
  )
  if (!res.ok) return {ok: false, status: res.status, repos: []}
  const data: any = await res.json()
  return {ok: true, status: res.status, repos: Array.isArray(data?.repositories) ? data.repositories : []}
}

export function registerGithubRoutes(router: any, logger: {error: (msg: string) => void}): void {
  // GET /api/github/repos — auto-discovers installation and tags each repo with `appInstalled`
  router.get('/github/repos', async (req: any, res: any) => {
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
      if (installationId && hasAppCredentials()) {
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
        } else if (instResult.status === 404 || instResult.status === 403) {
          // Re-check once in case the user reinstalled the app with a new installation ID
          const rediscovered = await discoverAndSaveInstallation(ghToken, session.githubId, session.username)
          if (rediscovered) {
            installationId = rediscovered
            installationStatus = 'connected'
            const retry = await fetchInstallationRepos(ghToken, rediscovered)
            installedRepos = retry.ok ? retry.repos : []
          } else {
            installationId = null
            installationStatus = 'disconnected'
            await db.query(
              `UPDATE users SET github_installation_id = NULL, installation_status = 'disconnected', updated_at = NOW()
               WHERE github_id = $1`,
              [session.githubId]
            )
          }
        }
      }

      const installedSet = new Set(installedRepos.map(r => r.full_name))

      let userRepos: any[] = []
      const allRes = await fetch('https://api.github.com/user/repos?sort=updated&per_page=100', {
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: 'application/vnd.github+json'
        }
      })
      if (allRes.ok) {
        const data: any = await allRes.json()
        userRepos = Array.isArray(data) ? data : []
      }

      // Merge installation repos + user repos (deduped) so repos missing the app can display a warning
      const merged = new Map<string, any>()
      for (const r of installedRepos) {
        if (r?.full_name) merged.set(r.full_name, r)
      }
      for (const r of userRepos) {
        if (r?.full_name && !merged.has(r.full_name)) merged.set(r.full_name, r)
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
      logger.error(`GitHub Repos Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to load repositories'})
    }
  })

  // GET /api/github/discover-installation — locates the user's GitHub App installation
  router.get('/github/discover-installation', async (req: any, res: any) => {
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
        const {octokit} = await createInstallationOctokit(Number(installationId))
        const reposRes = await octokit.request('GET /installation/repositories', {per_page: 100})
        const accessible = (reposRes.data.repositories || []).map((r: any) => r.full_name)
        if (accessible.length === 0) {
          return res.json({valid: true, status: 'empty', accessibleRepos: []})
        }
        return res.json({valid: true, status: 'connected', accessibleRepos: accessible})
      } catch (apiErr: any) {
        const status = apiErr?.status
        if (status === 404 || status === 403) {
          await db.query(
            `UPDATE users SET installation_status = 'disconnected', updated_at = NOW() WHERE github_id = $1`,
            [session.githubId]
          )
          return res.json({valid: false, status: 'disconnected'})
        }
        return res.json({valid: true, status: 'unknown'})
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
      if (!repo || typeof repo !== 'string' || !REPO_NAME_REGEX.test(repo) || !['add', 'remove'].includes(action)) {
        return res.status(400).json({error: 'Invalid repo or action'})
      }

      const userRes = await db.query(
        'SELECT plan, selected_repos, github_installation_id FROM users WHERE github_id = $1',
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
            error: `Free plan supports up to ${FREE_MAX_REPOS} repositories. Upgrade to Starter or Pro for unlimited repositories.`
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
        if (instResult.ok && !instResult.repos.some(r => r.full_name === repo)) {
          return res.status(409).json({
            error: `PRIX GitHub App does not have access to ${repo} yet.`,
            code: 'app_not_installed',
            installUrl: getInstallUrl(installationId, appSlug)
          })
        }
      } else if (installationId && repositoryId) {
        const ghToken = getGhToken(req)
        if (!ghToken) {
          return res.status(401).json({error: 'GitHub session expired. Please sign in again.'})
        }
        const ownsInstallation = await userOwnsInstallation(ghToken, installationId, session.githubId)
        if (!ownsInstallation) {
          return res.status(403).json({error: 'Installation does not belong to authenticated user.'})
        }
      }

      const nextRepos =
        action === 'add'
          ? Array.from(new Set([...currentRepos, repo]))
          : currentRepos.filter(r => r !== repo)

      await db.query(
        'UPDATE users SET selected_repos = $1::jsonb, updated_at = NOW() WHERE github_id = $2',
        [JSON.stringify(nextRepos), session.githubId]
      )

      return res.json({success: true, selectedRepos: nextRepos})
    } catch (err: any) {
      logger.error(`Select Repo Error: ${err.message}`)
      return res.status(500).json({error: 'Failed to update selected repositories'})
    }
  })
}
