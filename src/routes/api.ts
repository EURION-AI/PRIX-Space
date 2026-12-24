/**
 * PRIX Express API Router
 *
 * Mounts custom HTTP routes under `/api` with CORS and optional shared-secret
 * authentication via `PRIX_API_SECRET`.
 */

import {json} from 'express'
import {handleMount, createInstallationOctokit} from '../mount'

const DEFAULT_ALLOWED_ORIGINS = [
  'https://www.prixai.xyz',
  'https://prixai.xyz',
  'http://localhost:3000'
]

export function requirePrixApiAuth(req: any, res: any, next: any): void {
  const secret = process.env.PRIX_API_SECRET
  if (!secret) {
    return next()
  }
  const authHeader = req.headers.authorization || ''
  if (authHeader !== `Bearer ${secret}`) {
    return res.status(401).json({success: false, error: 'Unauthorized'})
  }
  next()
}

export function registerPrixApiRoutes(
  router: any,
  logger: {error: (msg: string) => void}
): void {
  router.use(json())

  // CORS configuration
  router.use((req: any, res: any, next: any) => {
    const origin = req.headers.origin
    const extraOrigins = (process.env.PRIX_ALLOWED_ORIGINS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    const allowedOrigins = [...DEFAULT_ALLOWED_ORIGINS, ...extraOrigins]

    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
    }

    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

    if (req.method === 'OPTIONS') {
      res.sendStatus(200)
      return
    }
    next()
  })

  // Mount Endpoint
  router.post('/github/mount', requirePrixApiAuth, async (req: any, res: any) => {
    try {
      const result = await handleMount(req.body)
      res.status(result.success ? 200 : 400).json(result)
    } catch (err: any) {
      logger.error(`API Error: ${err.message}`)
      res.status(500).json({success: false, error: 'Internal Server Error'})
    }
  })

  // Toggle Install Endpoint — add/remove a specific repo from the installation
  router.post(
    '/github/toggle-install',
    requirePrixApiAuth,
    async (req: any, res: any) => {
      try {
        const {installationId, repositoryId, action} = req.body
        if (
          !installationId ||
          !repositoryId ||
          !['add', 'remove'].includes(action)
        ) {
          return res.status(400).json({
            success: false,
            error:
              'Missing or invalid fields: installationId, repositoryId, action'
          })
        }

        const {octokit} = await createInstallationOctokit(installationId)

        if (action === 'add') {
          await octokit.request(
            'PUT /user/installations/{installation_id}/repositories/{repository_id}',
            {
              installation_id: installationId,
              repository_id: repositoryId
            }
          )
        } else {
          await octokit.request(
            'DELETE /user/installations/{installation_id}/repositories/{repository_id}',
            {
              installation_id: installationId,
              repository_id: repositoryId
            }
          )
        }

        res.json({success: true})
      } catch (err: any) {
        logger.error(`Toggle Install Error: ${err.message}`)
        res.status(500).json({success: false, error: err.message})
      }
    }
  )
}
