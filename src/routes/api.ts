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
import {timingSafeCompare} from '../auth/session'
import {getAllowedOrigins} from '../billing/constants'
import {registerAuthRoutes} from './auth'
import {registerGithubRoutes} from './github-routes'
import {registerBillingRoutes} from './billing'
import {registerCommunityRoutes} from './community'
import {registerVerification} from '../verification/routes'
import {registerIntelligenceRoutes} from '../intelligence/routes'
import {registerConnectedRoutes} from '../connected/routes'
import {registerAutonomousRoutes} from '../autonomous/routes'
import {registerTeamRoutes} from '../teams/routes'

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

export function registerPrixApiRoutes(router: any, logger: {error: (msg: string) => void}): void {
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
    if (
      req.method === 'POST' &&
      !['/paypal/webhook', '/razorpay/webhook'].includes(req.path) &&
      ((origin && !allowedOrigins.includes(origin)) || (!origin && req.headers.cookie))
    ) {
      return res.status(403).json({error: 'Invalid origin'})
    }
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

  // Modular Hardened Sub-Routers
  registerAuthRoutes(router, logger)
  registerGithubRoutes(router, logger)
  registerVerification(router)
  registerIntelligenceRoutes(router)
  registerConnectedRoutes(router)
  registerAutonomousRoutes(router)
  registerTeamRoutes(router)
  for (const path of ['/razorpay/checkout', '/paypal/checkout', '/subscription/upgrade']) {
    router.post(path, requirePrixApiAuth, (req: any, res: any, next: any) => {
      if (req.headers['x-prix-region'] !== req.body?.region)
        return res.status(409).json({code: 'checkout_region_changed', error: 'Refresh regional pricing'})
      next()
    })
  }
  registerBillingRoutes(router, logger)
  registerCommunityRoutes(router, logger)
}
