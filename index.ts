import {Probot, ApplicationFunctionOptions} from 'probot'
import {setupWebhook} from './src/github/webhook'
import {initSentry, Sentry} from './src/monitoring/sentry'
import {trackEvent, trackError} from './src/analytics/events'

/**
 * PRIX AI V2 - Simplified PR Reviewer
 * 
 * Simple architecture: GitHub webhook → diff extraction → LLM → JSON validation → UI rendering
 */

export default (app: Probot, {getRouter}: ApplicationFunctionOptions) => {
  // Initialize error monitoring
  initSentry()
  app.log.info('PRIX AI V2 Service Started')
  trackEvent('SERVICE_STARTED', {version: process.env.npm_package_version})

  // SECURITY: Webhook secret verification is handled automatically by Probot
  if (!process.env.WEBHOOK_SECRET) {
    app.log.error('SECURITY WARNING: WEBHOOK_SECRET not set. Webhook verification is DISABLED.')
    app.log.error('Set WEBHOOK_SECRET environment variable to secure your webhooks.')
  }

  // Sanitize Private Key
  if (process.env.PRIVATE_KEY) {
    process.env.PRIVATE_KEY = process.env.PRIVATE_KEY.replace(/\\n/g, '\n').replace(/^"(.*)"$/, '$1')
  }

  // Setup webhook handlers
  setupWebhook(app)
}
