/**
 * PRIX Express API Router
 *
 * Mounts all backend API routes under `/api` with:
 *   - Strict CORS allowlist + credentials support
 *   - Constant-time shared-secret verification (`PRIX_API_SECRET`)
 *   - Raw body capture for exact webhook HMAC verification
 *   - Hardened Auth, GitHub, Billing (Razorpay/PayPal), and Community sub-routers
 */

import {json} from 'express'
import {handleMount, createInstallationOctokit} from '../mount'
import {timingSafeCompare} from '../auth/session'
import {getAllowedOrigins} from '../billing/constants'
import {registerAuthRoutes} from './auth'
import {registerGithubRoutes} from './github-routes'
import {registerBillingRoutes} from './billing'
import {registerCommunityRoutes} from './community'

export function requirePrixApiAuth(req: any, res: any, next: any): void {
  const secret = process.env.PRIX_API_SECRET
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({success: false, error: 'API secret not configured'})
    }
    return next()
  }
  const authHeader = typeof req.headers?.authorization === 'string' ? req.headers.authorization : ''
  const expected = `Bearer ${secret}`
  if (!timingSafeCompare(authHeader, expected)) {
    return res.status(401).json({success: false, error: 'Unauthorized'})
  }
  next()
}

export function registerPrixApiRoutes(
  router: any,
  logger: {error: (msg: string) => void}
): void {
  router.use(
    json({
      limit: '1mb',
      verify: (req: any, _res: any, buf: Buffer) => {
        req.rawBody = buf
      }
    })
  )

  // CORS configuration
  router.use((req: any, res: any, next: any) => {
    const origin = req.headers.origin
    const allowedOrigins = getAllowedOrigins()

    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Credentials', 'true')
    }

    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Prix-Session, X-CSRF-Token, X-Razorpay-Signature'
    )

    if (req.method === 'OPTIONS') {
      res.sendStatus(200)
      return
    }
    next()
  })

  // Health Check
  router.get('/health', (_req: any, res: any) => {
    res.json({ok: true, service: 'prix-api'})
  })

  // Mount Endpoint (protected by PRIX_API_SECRET)
  router.post('/github/mount', requirePrixApiAuth, async (req: any, res: any) => {
    try {
      const result = await handleMount(req.body)
      res.status(result.success ? 200 : 400).json(result)
    } catch (err: any) {
      logger.error(`API Error: ${err.message}`)
      res.status(500).json({success: false, error: 'Internal Server Error'})
    }
  })

  // Toggle Install Endpoint (protected by PRIX_API_SECRET)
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
        res.status(500).json({success: false, error: 'Failed to toggle repository installation'})
      }
    }
  )

  // Modular Hardened Sub-Routers
  registerAuthRoutes(router, logger)
  registerGithubRoutes(router, logger)
  registerBillingRoutes(router, logger)
  registerCommunityRoutes(router, logger)
}
