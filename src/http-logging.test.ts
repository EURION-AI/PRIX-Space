import {REDACT_PATHS, createSafeLoggingOptions, redactUrl} from './http-logging'

describe('HTTP logging secret redaction', () => {
  test('redacts sensitive OAuth and invite query params while keeping safe params', () => {
    expect(
      redactUrl('/api/auth/callback?code=gh_secret_code&state=csrf123&next=%2Fcheckout%3Fplan%3Dpro')
    ).toBe('/api/auth/callback?code=%5BREDACTED%5D&state=%5BREDACTED%5D&next=%2Fcheckout%3Fplan%3Dpro')

    expect(redactUrl('/api/auth/github?next=%2Fcheckout%3Fplan%3Dpro')).toBe(
      '/api/auth/github?next=%2Fcheckout%3Fplan%3Dpro'
    )
    expect(redactUrl('/api/health')).toBe('/api/health')
    expect(redactUrl('/dashboard?tab=team&invite=tok_123456')).toBe(
      '/dashboard?tab=team&invite=%5BREDACTED%5D'
    )
  })

  test('serializers strip all request and response headers including auth, cookies, and signatures', () => {
    const opts = createSafeLoggingOptions()
    const serializedReq = opts.serializers.req({
      id: 'req-1',
      method: 'GET',
      url: '/api/auth/callback?code=abc&state=xyz',
      headers: {
        authorization: 'Bearer super-secret-api-key',
        cookie: 'prix_session=abc; prix_gh_token=def',
        'x-ip-token': 'jwt',
        'x-hub-signature-256': 'sha256=deadbeef'
      },
      query: {code: 'abc', state: 'xyz'}
    })
    expect(serializedReq).toEqual({
      id: 'req-1',
      method: 'GET',
      url: '/api/auth/callback?code=%5BREDACTED%5D&state=%5BREDACTED%5D'
    })
    expect(JSON.stringify(serializedReq)).not.toContain('super-secret-api-key')
    expect(JSON.stringify(serializedReq)).not.toContain('prix_session')

    const serializedRes = opts.serializers.res({
      statusCode: 302,
      headers: {'set-cookie': ['prix_session=secret; HttpOnly']}
    })
    expect(serializedRes).toEqual({statusCode: 302})
    expect(JSON.stringify(serializedRes)).not.toContain('secret')
  })

  test('downgrades routine 2xx/3xx logs to debug while preserving 4xx warn and 5xx error', () => {
    const opts = createSafeLoggingOptions()
    expect(opts.customLogLevel({statusCode: 200}, undefined)).toBe('debug')
    expect(opts.customLogLevel({statusCode: 302}, undefined)).toBe('debug')
    expect(opts.customLogLevel({statusCode: 401}, undefined)).toBe('warn')
    expect(opts.customLogLevel({statusCode: 500}, undefined)).toBe('error')
    expect(opts.customLogLevel({statusCode: 200}, new Error('boom'))).toBe('error')
  })

  test('redact paths cover all credential headers', () => {
    for (const p of [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'req.headers["x-prix-session"]',
      'req.headers["x-ip-token"]',
      'req.headers["x-hub-signature-256"]',
      'req.headers["x-razorpay-signature"]',
      'req.headers["paypal-transmission-sig"]'
    ]) {
      expect(REDACT_PATHS).toContain(p)
    }
  })
})
