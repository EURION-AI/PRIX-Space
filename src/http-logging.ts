/**
 * Safe HTTP logging options for Probot / pino-http.
 *
 * Ensures Authorization headers (PRIX_API_SECRET), session/OAuth cookies,
 * webhook signatures, HF proxy IP tokens, and OAuth callback query strings
 * are never written to production stdout or Hugging Face Space logs.
 */

export const SENSITIVE_QUERY_PARAMS = new Set([
  'code',
  'state',
  'token',
  'invite',
  'access_token',
  'refresh_token',
  'id_token',
  'razorpay_signature',
  'signature',
  'secret'
])

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-prix-session"]',
  'req.headers["x-ip-token"]',
  'req.headers["x-hub-signature"]',
  'req.headers["x-hub-signature-256"]',
  'req.headers["x-razorpay-signature"]',
  'req.headers["paypal-transmission-sig"]',
  'req.headers["paypal-cert-url"]',
  'req.headers["x-csrf-token"]',
  'req.query.code',
  'req.query.state',
  'req.query.token',
  'req.query.invite',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'headers["set-cookie"]'
]

export function redactUrl(rawUrl: string | undefined): string {
  if (!rawUrl || typeof rawUrl !== 'string') return ''
  const qIdx = rawUrl.indexOf('?')
  if (qIdx === -1) return rawUrl

  const pathPart = rawUrl.slice(0, qIdx)
  const queryPart = rawUrl.slice(qIdx + 1)
  try {
    const params = new URLSearchParams(queryPart)
    let changed = false
    for (const key of Array.from(params.keys())) {
      if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
        params.set(key, '[REDACTED]')
        changed = true
      }
    }
    if (!changed) return rawUrl
    return `${pathPart}?${params.toString()}`
  } catch {
    return `${pathPart}?[REDACTED]`
  }
}

export function createSafeLoggingOptions() {
  return {
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]'
    },
    serializers: {
      req(req: any) {
        return {
          id: req?.id,
          method: req?.method,
          url: redactUrl(req?.url)
        }
      },
      res(res: any) {
        return {
          statusCode: res?.statusCode
        }
      }
    },
    customLogLevel(res: any, err: any) {
      if (err || (res?.statusCode && res.statusCode >= 500)) return 'error' as const
      if (res?.statusCode && res.statusCode >= 400) return 'warn' as const
      return 'debug' as const
    }
  }
}
