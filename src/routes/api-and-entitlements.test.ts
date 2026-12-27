jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

jest.mock('../supabase', () => ({
  db: {query: jest.fn()}
}))

import {buildSanitizedUsage, getCapabilitiesForPlan, hasFeature, normalizePlan, PLAN_CAPABILITIES} from '../entitlements'
import {registerPrixApiRoutes, requirePrixApiAuth} from './api'

describe('entitlements edge cases', () => {
  test('normalizePlan maps known tiers and falls back safely to free', () => {
    expect(normalizePlan('FREE')).toBe('free')
    expect(normalizePlan(' starter ')).toBe('starter')
    expect(normalizePlan('pro')).toBe('pro')
    expect(normalizePlan('pro_plus')).toBe('pro_plus')
    expect(normalizePlan('team')).toBe('team')
    expect(normalizePlan('enterprise')).toBe('free')
    expect(normalizePlan(null)).toBe('free')
    expect(normalizePlan(undefined)).toBe('free')
  })

  test('preserves exact audited plan baseline and feature gates', () => {
    expect(PLAN_CAPABILITIES.free).toMatchObject({
      privateRepos: false,
      maxSelectedRepos: 5,
      monthlyReviewsLimit: 15,
      dailyReviewsLimit: 5,
      monthlyFixesLimit: 3,
      monthlyPlansLimit: 3
    })
    expect(PLAN_CAPABILITIES.starter).toMatchObject({privateRepos: false, combinedMonthlyLimit: 400, monthlyPlansLimit: 50})
    expect(PLAN_CAPABILITIES.pro).toMatchObject({privateRepos: true, combinedMonthlyLimit: 1000})
    expect(PLAN_CAPABILITIES.pro_plus).toMatchObject({privateRepos: true, combinedMonthlyLimit: 1500})
    expect(PLAN_CAPABILITIES.team).toMatchObject({privateRepos: true, combinedMonthlyLimit: 3000})

    expect(hasFeature('free', 'repo_audit')).toBe(false)
    expect(hasFeature('starter', 'repo_audit')).toBe(true)
    expect(hasFeature('starter', 'repo_memory')).toBe(false)
    expect(hasFeature('pro', 'repo_memory')).toBe(true)
    expect(hasFeature('pro', 'scheduled_audits')).toBe(false)
    expect(hasFeature('pro_plus', 'scheduled_audits')).toBe(true)
    expect(hasFeature('pro_plus', 'organizations')).toBe(false)
    expect(hasFeature('team', 'organizations')).toBe(true)
    expect(getCapabilitiesForPlan('unknown').plan).toBe('free')
  })

  test('buildSanitizedUsage handles null fields and strips internal AI budget/model metadata', () => {
    const empty = buildSanitizedUsage(null)
    expect(empty).toMatchObject({
      plan: 'free',
      reviewsMonthly: 0,
      reviewsDaily: 0,
      fixesMonthly: 0,
      plansMonthly: 0,
      combinedMonthly: 0,
      resetAt: null
    })

    const full = buildSanitizedUsage({
      plan: 'pro_plus',
      prs_reviewed_monthly: 55,
      prs_reviewed_daily: 4,
      auto_prs_monthly: 12,
      issues_planned_monthly: 8,
      monthly_grand_total: 75,
      last_reset_at: '2026-12-01T00:00:00.000Z',
      ai_budget_cap_usd: 15.0,
      ai_spend_usd: 3.12,
      model_id: 'secret-model'
    })
    expect(full.resetAt).toBe('2026-12-01T00:00:00.000Z')
    expect(JSON.stringify(full)).not.toMatch(/ai_budget|ai_spend|secret-model|15\.0|3\.12/)
  })
})

describe('routes/api security & mounting', () => {
  const origSecret = process.env.PRIX_API_SECRET
  const origEnv = process.env.NODE_ENV

  afterEach(() => {
    process.env.PRIX_API_SECRET = origSecret
    process.env.NODE_ENV = origEnv
  })

  test('requirePrixApiAuth enforces secret in prod, dev passthrough without secret, and bearer match', () => {
    const mkRes = () => {
      const r: any = {statusCode: 200, body: null, status(c: number) { this.statusCode = c; return this }, json(d: any) { this.body = d; return this }}
      return r
    }

    delete process.env.PRIX_API_SECRET
    process.env.NODE_ENV = 'production'
    const resProd = mkRes()
    requirePrixApiAuth({headers: {}}, resProd, jest.fn())
    expect(resProd.statusCode).toBe(503)

    process.env.NODE_ENV = 'test'
    const nextDev = jest.fn()
    requirePrixApiAuth({headers: {}}, mkRes(), nextDev)
    expect(nextDev).toHaveBeenCalledTimes(1)

    process.env.PRIX_API_SECRET = 'super-secret-value-12345'
    const resBad = mkRes()
    requirePrixApiAuth({headers: {authorization: 'Bearer wrong'}}, resBad, jest.fn())
    expect(resBad.statusCode).toBe(401)

    const nextOk = jest.fn()
    requirePrixApiAuth({headers: {authorization: 'Bearer super-secret-value-12345'}}, mkRes(), nextOk)
    expect(nextOk).toHaveBeenCalledTimes(1)
  })

  test('registerPrixApiRoutes mounts health, CORS guard, region check, and all Phase 1–6 routers', () => {
    const middlewares: any[] = []
    const getRoutes = new Map<string, any>()
    const postRoutes = new Map<string, any[]>()
    const router = {
      use: (fn: any) => middlewares.push(fn),
      get: (path: string, ...hs: any[]) => getRoutes.set(path, hs[hs.length - 1]),
      post: (path: string, ...hs: any[]) => postRoutes.set(path, hs)
    }
    registerPrixApiRoutes(router, {error: jest.fn()})

    // Health check
    const healthRes: any = {body: null, json(d: any) { this.body = d }}
    getRoutes.get('/health')({}, healthRes)
    expect(healthRes.body).toEqual({ok: true, service: 'prix-api'})

    // CORS middleware rejects forged origin and cookie-without-origin POST
    const corsMw = middlewares[1]
    const mkRes = () => {
      const r: any = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader(k: string, v: string) { this.headers[k] = v },
        status(c: number) { this.statusCode = c; return this },
        json(d: any) { this.body = d; return this },
        sendStatus(c: number) { this.statusCode = c; return this }
      }
      return r
    }
    const evilRes = mkRes()
    corsMw({method: 'POST', path: '/entitlements', headers: {origin: 'https://evil.example'}}, evilRes, jest.fn())
    expect(evilRes.statusCode).toBe(403)

    const cookieNoOrigin = mkRes()
    corsMw({method: 'POST', path: '/entitlements', headers: {cookie: 'prix=1'}}, cookieNoOrigin, jest.fn())
    expect(cookieNoOrigin.statusCode).toBe(403)

    const webhookRes = mkRes()
    const nextWebhook = jest.fn()
    corsMw({method: 'POST', path: '/razorpay/webhook', headers: {}}, webhookRes, nextWebhook)
    expect(nextWebhook).toHaveBeenCalledTimes(1)

    const optRes = mkRes()
    corsMw({method: 'OPTIONS', path: '/health', headers: {}}, optRes, jest.fn())
    expect(optRes.statusCode).toBe(200)

    // Verify all Phase 2–6 routes mounted
    for (const p of [
      '/verification/callback',
      '/verification/jobs',
      '/entitlements',
      '/intelligence/index',
      '/intelligence/audits',
      '/intelligence/memory',
      '/intelligence/chat',
      '/intelligence/docs',
      '/connected/workspaces',
      '/connected/analyze',
      '/autonomous/runs',
      '/teams/orgs',
      '/razorpay/checkout',
      '/paypal/checkout',
      '/subscription/upgrade'
    ]) {
      expect(postRoutes.has(p)).toBe(true)
    }
  })
})
