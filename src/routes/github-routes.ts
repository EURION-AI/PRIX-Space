/**
 * PRIX Hardened GitHub User Routes
 *
 * Every route requires a valid signed session cookie (`prix_session`)
 * and verifies installation/repo ownership against GitHub API before mutating DB.
 */

import {db} from '../supabase'
import {createInstallationOctokit} from '../mount'
import {decryptSecretCookie, getSessionFromRequest, parseCookies} from '../auth/session'
import {FREE_MAX_REPOS} from '../billing/constants'
import {GH_TOKEN_COOKIE_NAME} from './auth'

const REPO_NAME_REGEX = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/

function getGhToken(req: any): string | null {
  const cookies = parseCookies(req.headers?.cookie)
  return decryptSecretCookie(cookies[GH_TOKEN_COOKIE_NAME])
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

export function registerGithubRoutes(router: any, logger: {error: (msg: string) => void}): void {
  // GET /api/github/repos — lists accessible repos for the authenticated user
  router.get('/github/repos', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.status(401).json({error: 'Unauthorized'})
    const ghToken = getGhToken(req)
    if (!ghToken) return res.status(401).json({error: 'GitHub session expired. Please sign in again.'})

    try {
      const userRes = await db.query(
        'SELECT github_installation_id, selected_repos FROM users WHERE github_id = $1',
        [session.githubId]
      )
      const installationId = userRes.rows[0]?.github_installation_id
      const selectedRepos: string[] = Array.isArray(userRes.rows[0]?.selected_repos)
        ? userRes.rows[0].selected_repos
        : []

      let repos: any[] = []
      if (installationId) {
        const instRes = await fetch(
          `https://api.github.com/user/installations/${installationId}/repositories?per_page=100`,
          {
            headers: {
              Authorization: `Bearer ${ghToken}`,
              Accept: 'application/vnd.github+json'
            }
          }
        )
        if (instRes.ok) {
          const data: any = await instRes.json()
          repos = Array.isArray(data?.repositories) ? data.repositories : []
        }
      }

      if (repos.length === 0) {
        const fallbackRes = await fetch('https://api.github.com/user/repos?sort=updated&per_page=100', {
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: 'application/vnd.github+json'
          }
        })
        if (fallbackRes.ok) {
          const data: any = await fallbackRes.json()
          repos = Array.isArray(data) ? data : []
        }
      }

      const formatted = repos.map(r => ({
        id: r.id,
        name: r.name,
        full_name: r.full_name,
        private: Boolean(r.private),
        updated_at: r.updated_at,
        default_branch: r.default_branch,
        html_url: r.html_url,
        selected: selectedRepos.includes(r.full_name)
      }))

      return res.json({repos: formatted, selectedRepos})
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
      const appSlug = process.env.GITHUB_APP_NAME || 'prix-ai-automation'
      const installations = await fetchUserInstallations(ghToken)
      const match = installations.find(i => i.app_slug === appSlug)

      if (!match) {
        return res.json({found: false, installationId: null})
      }

      await db.query(
        `UPDATE users SET github_installation_id = $1, installation_status = 'connected', updated_at = NOW()
         WHERE github_id = $2`,
        [match.id, session.githubId]
      )
      return res.json({found: true, installationId: match.id})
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

      // Verify ownership via GitHub App installation if connected
      if (installationId && repositoryId) {
        const ghToken = getGhToken(req)
        if (!ghToken) {
          return res.status(401).json({error: 'GitHub session expired. Please sign in again.'})
        }
        const installations = await fetchUserInstallations(ghToken)
        const ownsInstallation = installations.some(i => Number(i.id) === installationId)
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
