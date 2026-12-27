import {Probot, ApplicationFunctionOptions} from 'probot'
import {initSentry} from './src/monitoring/sentry'
import {trackEvent} from './src/analytics/events'
import {registerPrixApiRoutes} from './src/routes/api'
import {getQueueLength} from './src/queue'
import {getAiLimitHits} from './src/concurrency'
import {getOptionsFromEnv} from './src/webhooks/state'
import {registerPrEventListeners} from './src/webhooks/pr-events'
import {registerCommentCommandListeners} from './src/webhooks/comment-commands'

const debug: (...args: any[]) => void =
  process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => {}

/**
 * PRIX (AI PR Reviewer and Auditor)
 * Probot Service Entry Point
 */
export default (app: Probot, {getRouter}: ApplicationFunctionOptions) => {
  ;(app.log as any).level = 'warn'

  if (getRouter) {
    const router = getRouter()

    router.get('/', (_req, res) =>
      res.status(200).send('PRIX AI Auditor is active.')
    )
    router.get('/probot', (_req, res) =>
      res.status(200).send('PRIX AI Auditor is active.')
    )
    router.get('/health', (_req, res) =>
      res.status(200).json({
        status: 'ok',
        uptime: process.uptime(),
        timestamp: new Date().toISOString()
      })
    )
    router.get('/ready', (_req, res) =>
      res.status(200).json({
        ready: true,
        checks: {
          queueDepth: getQueueLength(),
          aiConcurrencyHits: getAiLimitHits()
        },
        uptime: process.uptime()
      })
    )
  }

  app.onAny(async (context: any) => {
    const payload = context.payload as any
    debug('[WEBHOOK RECEIVED]', {
      event: context.name,
      action: payload?.action,
      repo: payload?.repository?.full_name,
      timestamp: new Date().toISOString()
    })
  })

  if (getRouter) {
    registerPrixApiRoutes(getRouter('/api'), app.log)
  }

  initSentry()

  app.log.info('PRIX Service Started')
  trackEvent('SERVICE_STARTED', {version: process.env.npm_package_version})

  if (!process.env.WEBHOOK_SECRET) {
    app.log.error(
      'SECURITY WARNING: WEBHOOK_SECRET not set. Webhook verification is DISABLED.'
    )
    app.log.error(
      'Set WEBHOOK_SECRET environment variable to secure your webhooks.'
    )
  }

  if (process.env.PRIVATE_KEY) {
    process.env.PRIVATE_KEY = process.env.PRIVATE_KEY.replace(/\\n/g, '\n').replace(
      /^"(.*)"$/,
      '$1'
    )
  }

  registerPrEventListeners(app, getOptionsFromEnv)
  registerCommentCommandListeners(app, getOptionsFromEnv)
}
