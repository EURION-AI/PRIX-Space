import * as Sentry from '@sentry/node'

export function initSentry() {
  const dsn = process.env.SENTRY_DSN

  if (!dsn) {
    console.info('[SENTRY] DSN not set, error tracking disabled')
    return
  }

  Sentry.init({
    dsn,
    tracesSampleRate: 0.2,
    environment: process.env.NODE_ENV || 'production',
    release: process.env.npm_package_version
  })

  console.info('[SENTRY] Initialized')
}

export {Sentry}
