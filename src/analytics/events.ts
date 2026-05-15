export function trackEvent(name: string, data?: Record<string, any>) {
  const timestamp = new Date().toISOString()
  const eventData = {
    timestamp,
    event: name,
    ...data
  }

  console.log('[ANALYTICS]', JSON.stringify(eventData))
}

export function trackError(error: Error, context?: Record<string, any>) {
  const timestamp = new Date().toISOString()
  const errorData = {
    timestamp,
    event: 'ERROR',
    error: error.message,
    stack: error.stack,
    ...context
  }

  console.error('[ANALYTICS_ERROR]', JSON.stringify(errorData))
}
