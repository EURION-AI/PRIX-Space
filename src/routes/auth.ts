/**
 * PRIX Auth Routes (GitHub OAuth + Signed Session Cookies)
 *
 * Concurrency & performance design:
 *   - Zero shared mutable state — safe for unlimited simultaneous sign-ins.
 *   - Atomic `INSERT ... ON CONFLICT (github_id) DO UPDATE ... RETURNING *, (xmax = 0) AS is_new`
 *     eliminates the extra pre-SELECT round-trip AND the same-user double-tab race.
 *   - `AbortSignal.timeout()` on all GitHub OAuth HTTP calls so upstream stalls fail fast.
 */

import * as crypto from 'crypto'
import {currentAccount} from '../period'
import {evaluateBudgetMode} from '../budget'
import {db} from '../supabase'
import {
  AFFILIATE_COOKIE_NAME,
  OAUTH_STATE_COOKIE_NAME,
  OAUTH_STATE_TTL_SECONDS,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  encryptSecretCookie,
  generateAffiliateCode,
  generateOAuthState,
  getSessionFromRequest,
  hashIP,
  isProd,
  parseCookies,
  serializeCookie,
  signSessionToken,
  timingSafeCompare
} from '../auth/session'
import {PLAN_LIMITS, validateRedirectUrl} from '../billing/constants'

export const GH_TOKEN_COOKIE_NAME = 'prix_gh_token'
export const OAUTH_NEXT_COOKIE_NAME = 'prix_oauth_next'
const OAUTH_TIMEOUT_MS = 8_000

/**
 * Accepts only same-origin relative paths (prevents open redirects across OAuth).
 * Rejects protocol-relative URLs, backslashes, control characters, `/api/*`, and `/login` loops.
 */
export function sanitizeRelativeNext(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  if (
    !trimmed ||
    trimmed.length > 512 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return null
  }
  const pathname = trimmed.split(/[?#]/, 1)[0]
  if (pathname === '/login' || pathname.startsWith('/login/') || pathname.startsWith('/api/')) {
    return null
  }
  return trimmed
}

function getAppUrl(): string {
  return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(
    /\/$/,
    ''
  )
}

function getClientIp(req: any): string {
  const fwd = req.headers?.['x-forwarded-for']
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim()
  }
  return req.socket?.remoteAddress || 'unknown'
}

interface GitHubProfile {
  githubId: number
  username: string
  email: string | null
  avatarUrl: string | null
}

async function exchangeOAuthCode(code: string, clientId: string, clientSecret: string) {
  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {Accept: 'application/json', 'Content-Type': 'application/json'},
    body: JSON.stringify({client_id: clientId, client_secret: clientSecret, code}),
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
  })
  const tokenData: any = await tokenRes.json().catch(() => ({}))
  const ttl = Math.min(SESSION_TTL_SECONDS, Math.floor(Number(tokenData.expires_in ?? SESSION_TTL_SECONDS)))
  return tokenRes.ok && typeof tokenData.access_token === 'string' && ttl > 0
    ? {accessToken: tokenData.access_token as string, ttl}
    : null
}

async function fetchGitHubProfile(accessToken: string): Promise<GitHubProfile | null> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json'
  }
  const userRes = await fetch('https://api.github.com/user', {
    headers,
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
  })
  if (!userRes.ok) return null

  const ghUser: any = await userRes.json()
  let email: string | null = typeof ghUser.email === 'string' ? ghUser.email : null
  if (!email) {
    try {
      const emailsRes = await fetch('https://api.github.com/user/emails', {
        headers,
        signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
      })
      if (emailsRes.ok) {
        const emails: any[] = await emailsRes.json()
        const primary = emails.find(e => e.primary && e.verified) || emails.find(e => e.verified)
        email = primary?.email || null
      }
    } catch {
      // non-fatal
    }
  }

  return {
    githubId: Number(ghUser.id),
    username: String(ghUser.login || '').substring(0, 100),
    email,
    avatarUrl: typeof ghUser.avatar_url === 'string' ? ghUser.avatar_url : null
  }
}

async function attributeReferralIfNew(
  incomingRef: string,
  profile: GitHubProfile,
  clientIp: string,
  logger: {error: (msg: string) => void}
): Promise<void> {
  try {
    const affRes = await db.query(
      'SELECT id, github_id, affiliate_code FROM affiliate_users WHERE affiliate_code = $1',
      [incomingRef]
    )
    if (!affRes.rowCount || Number(affRes.rows[0].github_id) === profile.githubId) return

    const aff = affRes.rows[0]
    const ipHash = process.env.IP_SALT ? hashIP(clientIp) : 'hashed_unavailable'
    const dup = await db.query(
      'SELECT id FROM referrals WHERE referred_github_id = $1 OR (affiliate_id = $3 AND referred_ip_hash = $2 AND referred_ip_hash != $4)',
      [profile.githubId, ipHash, aff.id, 'hashed_unavailable']
    )
    if (dup.rowCount && dup.rowCount > 0) return

    const inserted = await db.query(
      `INSERT INTO referrals (id, affiliate_id, referred_github_id, referred_username, referred_ip_hash)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [`ref_${crypto.randomUUID()}`, aff.id, profile.githubId, profile.username, ipHash]
    )
    if (inserted.rowCount === 0) return

    await Promise.all([
      db.query('UPDATE affiliate_users SET referral_count = referral_count + 1 WHERE id = $1', [aff.id]),
      db.query(
        `INSERT INTO daily_aggregates (date, metric_category, metric_name, total_value, count)
         VALUES (CURRENT_DATE, 'affiliate', 'signups', 1, 1)
         ON CONFLICT (date, metric_category, metric_name)
         DO UPDATE SET total_value = daily_aggregates.total_value + 1, count = daily_aggregates.count + 1`
      )
    ])
  } catch (refErr: any) {
    logger.error(`Referral attribution error: ${refErr.message}`)
  }
}

export function formatUserResponse(row: any) {
  const budget = evaluateBudgetMode(
    row.plan,
    Number(row.ai_spend_usd || 0),
    Number(row.ai_budget_cap_usd) || null
  )
  const free = row.plan === 'free'
  const cap = PLAN_LIMITS[row.plan as keyof typeof PLAN_LIMITS] ?? PLAN_LIMITS.free
  const reviews = Number(row.prs_reviewed_monthly || 0)
  const fixes = Number(row.auto_prs_monthly || 0)
  const used = free
    ? reviews
    : row.plan === 'starter'
      ? reviews + fixes
      : Number(row.monthly_grand_total || 0)
  const primaryLimit = row.plan === 'starter' ? 400 : cap
  return {
    id: row.id,
    githubId: Number(row.github_id),
    username: row.username,
    email: row.email,
    avatarUrl: row.avatar_url,
    plan: row.plan || 'free',
    selectedRepos: Array.isArray(row.selected_repos) ? row.selected_repos : [],
    githubInstallationId: row.github_installation_id ? Number(row.github_installation_id) : null,
    installationStatus: row.installation_status || 'disconnected',
    prsReviewed: reviews,
    fixes,
    plans: Number(row.issues_planned_monthly || 0),
    dailyReviews: Number(row.prs_reviewed_daily || 0),
    resetsAt: free
      ? new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString()
      : row.plan_expires_at,
    usagePercent: Math.min(100, Math.floor((100 * used) / primaryLimit)),
    usageUsed: used,
    usageLimit: primaryLimit,
    usageMode: budget.mode,
    subscriptionId: row.subscription_id || null,
    renewalPlan: row.renewal_plan || null,
    renewalSwitchStatus: row.renewal_switch_status || null,
    renewalSwitchPlan: row.renewal_switch_plan || null,
    renewalSwitchError: row.renewal_switch_error || null,
    renewalApprovalUrl: row.renewal_approval_url || null,
    subscriptionProvider: row.subscription_provider || null,
    subscriptionStatus: row.subscription_status || 'none',
    cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    pausedAt: row.paused_at ? new Date(row.paused_at).toISOString() : null,
    lastPaymentError: row.last_payment_error ? 'Payment needs attention' : null,
    queuedPlan: row.queued_plan || null,
    planStartedAt: row.plan_started_at ? new Date(row.plan_started_at).toISOString() : null,
    planExpiresAt: !free && row.plan_expires_at ? new Date(row.plan_expires_at).toISOString() : null,
    billingDay: Number(row.billing_day || 1),
    usageLimitCap: cap,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  }
}

export function registerAuthRoutes(router: any, logger: {error: (msg: string) => void}): void {
  // GET /api/auth/github — returns GitHub OAuth authorization URL + sets state cookie
  router.get('/auth/github', (req: any, res: any) => {
    const clientId = process.env.GITHUB_CLIENT_ID
    if (!clientId) {
      return res.status(500).json({error: 'GitHub OAuth is not configured.'})
    }

    const state = generateOAuthState()
    const redirectUri = process.env.GITHUB_REDIRECT_URI || `${getAppUrl()}/api/auth/callback`

    const url = new URL('https://github.com/login/oauth/authorize')
    url.searchParams.set('client_id', clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    if (process.env.GITHUB_OAUTH_MODE === 'classic')
      url.searchParams.set('scope', 'read:user user:email repo')
    url.searchParams.set('state', state)

    const stateCookie = serializeCookie(OAUTH_STATE_COOKIE_NAME, state, {
      maxAge: OAUTH_STATE_TTL_SECONDS,
      httpOnly: true,
      secure: isProd(),
      sameSite: 'Lax'
    })
    const nextPath = sanitizeRelativeNext(req.query?.next)
    const existingCookies = parseCookies(req.headers?.cookie)
    if (nextPath) {
      res.setHeader('Set-Cookie', [
        stateCookie,
        serializeCookie(OAUTH_NEXT_COOKIE_NAME, nextPath, {
          maxAge: OAUTH_STATE_TTL_SECONDS,
          httpOnly: true,
          secure: isProd(),
          sameSite: 'Lax'
        })
      ])
    } else if (existingCookies[OAUTH_NEXT_COOKIE_NAME]) {
      res.setHeader('Set-Cookie', [
        stateCookie,
        serializeCookie(OAUTH_NEXT_COOKIE_NAME, '', {
          maxAge: 0,
          httpOnly: true,
          secure: isProd(),
          sameSite: 'Lax'
        })
      ])
    } else {
      res.setHeader('Set-Cookie', stateCookie)
    }

    if (req.query?.redirect === '1') {
      return res.redirect(url.toString())
    }
    return res.json({url: url.toString()})
  })

  // GET /api/auth/callback — validates state, exchanges code, sets signed session
  router.get('/auth/callback', async (req: any, res: any) => {
    const appUrl = getAppUrl()
    const clearStateCookie = serializeCookie(OAUTH_STATE_COOKIE_NAME, '', {
      maxAge: 0,
      httpOnly: true,
      secure: isProd(),
      sameSite: 'Lax'
    })
    const clearNextCookie = serializeCookie(OAUTH_NEXT_COOKIE_NAME, '', {
      maxAge: 0,
      httpOnly: true,
      secure: isProd(),
      sameSite: 'Lax'
    })
    const clearAuthCookies = [clearStateCookie, clearNextCookie]

    try {
      const {code, state, error} = req.query || {}
      if (error || !code || typeof code !== 'string') {
        res.setHeader('Set-Cookie', clearAuthCookies)
        return res.redirect(`${appUrl}/login?error=oauth_cancelled`)
      }

      const cookies = parseCookies(req.headers?.cookie)
      const storedState = cookies[OAUTH_STATE_COOKIE_NAME]
      if (!storedState || typeof state !== 'string' || !timingSafeCompare(storedState, state)) {
        res.setHeader('Set-Cookie', clearAuthCookies)
        return res.redirect(`${appUrl}/login?error=invalid_state`)
      }

      const clientId = process.env.GITHUB_CLIENT_ID
      const clientSecret = process.env.GITHUB_CLIENT_SECRET
      if (!clientId || !clientSecret) {
        res.setHeader('Set-Cookie', clearAuthCookies)
        return res.redirect(`${appUrl}/login?error=server_config`)
      }

      const token = await exchangeOAuthCode(code, clientId, clientSecret)
      if (!token) {
        res.setHeader('Set-Cookie', clearAuthCookies)
        return res.redirect(`${appUrl}/login?error=token_exchange_failed`)
      }

      const {accessToken, ttl} = token
      const profile = await fetchGitHubProfile(accessToken)
      if (!profile || !Number.isFinite(profile.githubId) || profile.githubId <= 0) {
        res.setHeader('Set-Cookie', clearAuthCookies)
        return res.redirect(`${appUrl}/login?error=github_user_failed`)
      }

      // Single atomic upsert: `(xmax = 0)` accurately detects true INSERT vs UPDATE
      // even if the same user double-clicks or completes OAuth in two tabs simultaneously.
      const candidateUserId = `user_${Date.now()}_${profile.githubId}_${crypto.randomUUID().split('-')[0]}`
      const upserted = await db.query(
        `INSERT INTO users (id, github_id, username, email, avatar_url)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (github_id) DO UPDATE SET
           username = EXCLUDED.username,
           email = COALESCE(EXCLUDED.email, users.email),
           avatar_url = EXCLUDED.avatar_url,
           updated_at = NOW()
         RETURNING *, (xmax = 0) AS is_new`,
        [candidateUserId, profile.githubId, profile.username, profile.email, profile.avatarUrl]
      )
      const userRow = upserted.rows[0]
      const isNewUser = userRow.is_new === true

      // Ensure affiliate row exists in parallel with referral attribution check
      const affCode = generateAffiliateCode(profile.username)
      const affUpsertPromise = db.query(
        `INSERT INTO affiliate_users (id, github_id, username, affiliate_code)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (github_id) DO NOTHING`,
        [
          `aff_${profile.githubId}_${crypto.randomUUID().split('-')[0]}`,
          profile.githubId,
          profile.username,
          affCode
        ]
      )

      const incomingRef = cookies[AFFILIATE_COOKIE_NAME]
      let refMessage = ''
      if (incomingRef && isNewUser) {
        await Promise.all([
          affUpsertPromise,
          attributeReferralIfNew(incomingRef, profile, getClientIp(req), logger)
        ])
      } else {
        await affUpsertPromise
        if (incomingRef && !isNewUser) {
          refMessage = '&message=account_exists_no_referral'
        }
      }

      const sessionToken = signSessionToken(
        {githubId: profile.githubId, username: profile.username},
        {ttlSeconds: ttl}
      )
      const encryptedGhToken = encryptSecretCookie(accessToken)
      const hasInstall = Boolean(
        userRow.github_installation_id && userRow.installation_status === 'connected'
      )
      const appName = process.env.GITHUB_APP_NAME || 'prix-ai-automation'

      const setCookies = [
        clearStateCookie,
        clearNextCookie,
        serializeCookie(SESSION_COOKIE_NAME, sessionToken, {
          maxAge: ttl,
          httpOnly: true,
          secure: isProd(),
          sameSite: 'Lax'
        }),
        serializeCookie(GH_TOKEN_COOKIE_NAME, encryptedGhToken, {
          maxAge: ttl,
          httpOnly: true,
          secure: isProd(),
          sameSite: 'Lax'
        })
      ]
      if (incomingRef) {
        setCookies.push(
          serializeCookie(AFFILIATE_COOKIE_NAME, '', {
            maxAge: 0,
            httpOnly: true,
            secure: isProd(),
            sameSite: 'Lax'
          })
        )
      }
      res.setHeader('Set-Cookie', setCookies)

      const nextPath = sanitizeRelativeNext(cookies[OAUTH_NEXT_COOKIE_NAME])
      let target: string
      if (nextPath) {
        const nextUrl = new URL(nextPath, appUrl)
        if (refMessage) nextUrl.searchParams.set('message', 'account_exists_no_referral')
        target = nextUrl.toString()
      } else {
        target = hasInstall
          ? `${appUrl}/dashboard${refMessage ? '?' + refMessage.slice(1) : ''}`
          : `${appUrl}/dashboard?pending_install=true&app=${encodeURIComponent(appName)}${refMessage}`
      }
      return res.redirect(validateRedirectUrl(target, `${appUrl}/dashboard`))
    } catch (err: any) {
      logger.error(`Auth Callback Error: ${err.message}`)
      res.setHeader('Set-Cookie', clearAuthCookies)
      return res.redirect(`${appUrl}/login?error=callback_error`)
    }
  })

  // POST /api/auth/logout
  router.post('/auth/logout', (_req: any, res: any) => {
    const expired = {maxAge: 0, httpOnly: true, secure: isProd(), sameSite: 'Lax' as const}
    res.setHeader('Set-Cookie', [
      serializeCookie(SESSION_COOKIE_NAME, '', expired),
      serializeCookie(GH_TOKEN_COOKIE_NAME, '', expired),
      serializeCookie(OAUTH_STATE_COOKIE_NAME, '', expired)
    ])
    return res.json({success: true})
  })

  // GET /api/auth/user — reads verified session cookie + fresh DB state
  router.get('/auth/user', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) {
      return res.status(401).json({authenticated: false, user: null})
    }

    try {
      const row = await currentAccount(session.githubId)
      if (!row) return res.status(401).json({authenticated: false, user: null})

      return res.json({authenticated: true, user: formatUserResponse(row)})
    } catch (err: any) {
      logger.error(`Auth User Error: ${err.message}`)
      return res.status(500).json({error: 'Internal Server Error'})
    }
  })
}
