/**
 * PRIX Auth Routes (GitHub OAuth + Signed Session Cookies)
 */

import * as crypto from 'crypto'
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

function getAppUrl(): string {
  return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://www.prixai.xyz').replace(/\/$/, '')
}

function getClientIp(req: any): string {
  const fwd = req.headers?.['x-forwarded-for']
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim()
  }
  return req.socket?.remoteAddress || 'unknown'
}

export function formatUserResponse(row: any) {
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
    prsReviewed: Number(row.prs_reviewed || 0),
    subscriptionId: row.subscription_id || null,
    subscriptionProvider: row.subscription_provider || null,
    queuedPlan: row.queued_plan || null,
    planStartedAt: row.plan_started_at ? new Date(row.plan_started_at).toISOString() : null,
    planExpiresAt: row.plan_expires_at ? new Date(row.plan_expires_at).toISOString() : null,
    billingDay: Number(row.billing_day || 1),
    usageLimitCap: row.usage_limit_cap != null ? Number(row.usage_limit_cap) : PLAN_LIMITS.free,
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
    const redirectUri =
      process.env.GITHUB_REDIRECT_URI || `${getAppUrl()}/api/auth/callback`

    const url = new URL('https://github.com/login/oauth/authorize')
    url.searchParams.set('client_id', clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('scope', 'read:user user:email repo')
    url.searchParams.set('state', state)

    res.setHeader(
      'Set-Cookie',
      serializeCookie(OAUTH_STATE_COOKIE_NAME, state, {
        maxAge: OAUTH_STATE_TTL_SECONDS,
        httpOnly: true,
        secure: isProd(),
        sameSite: 'Lax'
      })
    )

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

    try {
      const {code, state, error} = req.query || {}
      if (error || !code || typeof code !== 'string') {
        res.setHeader('Set-Cookie', clearStateCookie)
        return res.redirect(`${appUrl}/login?error=oauth_cancelled`)
      }

      const cookies = parseCookies(req.headers?.cookie)
      const storedState = cookies[OAUTH_STATE_COOKIE_NAME]
      if (!storedState || typeof state !== 'string' || !timingSafeCompare(storedState, state)) {
        res.setHeader('Set-Cookie', clearStateCookie)
        return res.redirect(`${appUrl}/login?error=invalid_state`)
      }

      const clientId = process.env.GITHUB_CLIENT_ID
      const clientSecret = process.env.GITHUB_CLIENT_SECRET
      if (!clientId || !clientSecret) {
        return res.redirect(`${appUrl}/login?error=server_config`)
      }

      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code
        })
      })
      const tokenData: any = await tokenRes.json()
      const accessToken = tokenData?.access_token
      if (!accessToken) {
        res.setHeader('Set-Cookie', clearStateCookie)
        return res.redirect(`${appUrl}/login?error=token_exchange_failed`)
      }

      const userRes = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json'
        }
      })
      if (!userRes.ok) {
        res.setHeader('Set-Cookie', clearStateCookie)
        return res.redirect(`${appUrl}/login?error=github_user_failed`)
      }
      const ghUser: any = await userRes.json()
      const githubId = Number(ghUser.id)
      const username = String(ghUser.login || '').substring(0, 100)
      const avatarUrl = typeof ghUser.avatar_url === 'string' ? ghUser.avatar_url : null

      let email: string | null = typeof ghUser.email === 'string' ? ghUser.email : null
      if (!email) {
        try {
          const emailsRes = await fetch('https://api.github.com/user/emails', {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Accept: 'application/vnd.github+json'
            }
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

      // Check if user already exists (for referral attribution)
      const existing = await db.query('SELECT id, github_installation_id, installation_status FROM users WHERE github_id = $1', [githubId])
      const isNewUser = existing.rowCount === 0
      const userId = isNewUser
        ? `user_${Date.now()}_${githubId}_${crypto.randomUUID().split('-')[0]}`
        : existing.rows[0].id

      const upserted = await db.query(
        `INSERT INTO users (id, github_id, username, email, avatar_url)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (github_id) DO UPDATE SET
           username = EXCLUDED.username,
           email = COALESCE(EXCLUDED.email, users.email),
           avatar_url = EXCLUDED.avatar_url,
           updated_at = NOW()
         RETURNING *`,
        [userId, githubId, username, email, avatarUrl]
      )

      // Ensure affiliate row exists
      const affCode = generateAffiliateCode(username)
      await db.query(
        `INSERT INTO affiliate_users (id, github_id, username, affiliate_code)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (github_id) DO NOTHING`,
        [`aff_${githubId}_${crypto.randomUUID().split('-')[0]}`, githubId, username, affCode]
      )

      // Attribute referral strictly for NEW users
      const incomingRef = cookies[AFFILIATE_COOKIE_NAME]
      let refMessage = ''
      if (incomingRef) {
        if (isNewUser) {
          try {
            const affRes = await db.query(
              'SELECT id, github_id, affiliate_code FROM affiliate_users WHERE affiliate_code = $1',
              [incomingRef]
            )
            if (affRes.rowCount && Number(affRes.rows[0].github_id) !== githubId) {
              const aff = affRes.rows[0]
              const ipHash = process.env.IP_SALT ? hashIP(getClientIp(req)) : 'hashed_unavailable'
              const dup = await db.query(
                'SELECT id FROM referrals WHERE referred_github_id = $1 OR (referred_ip_hash = $2 AND referred_ip_hash != $3)',
                [githubId, ipHash, 'hashed_unavailable']
              )
              if (dup.rowCount === 0) {
                await db.query(
                  `INSERT INTO referrals (id, affiliate_id, referred_github_id, referred_username, referred_ip_hash)
                   VALUES ($1, $2, $3, $4, $5)`,
                  [`ref_${crypto.randomUUID()}`, aff.id, githubId, username, ipHash]
                )
                await db.query(
                  'UPDATE affiliate_users SET referral_count = referral_count + 1 WHERE id = $1',
                  [aff.id]
                )
                await db.query(
                  `INSERT INTO affiliate_events (event_type, affiliate_id, affiliate_code, referrer_id, conversion_status, metadata)
                   VALUES ('conversion', $1, $2, $3, 'signed_up', $4)`,
                  [aff.id, aff.affiliate_code, githubId, JSON.stringify({username})]
                )
              }
            }
          } catch (refErr: any) {
            logger.error(`Referral attribution error: ${refErr.message}`)
          }
        } else {
          refMessage = '&message=account_exists_no_referral'
        }
      }

      const sessionToken = signSessionToken({githubId, username})
      const encryptedGhToken = encryptSecretCookie(accessToken)
      const userRow = upserted.rows[0]
      const hasInstall = Boolean(userRow.github_installation_id && userRow.installation_status === 'connected')
      const appName = process.env.GITHUB_APP_NAME || 'prix-ai-automation'

      const setCookies = [
        clearStateCookie,
        serializeCookie(SESSION_COOKIE_NAME, sessionToken, {
          maxAge: SESSION_TTL_SECONDS,
          httpOnly: true,
          secure: isProd(),
          sameSite: 'Lax'
        }),
        serializeCookie(GH_TOKEN_COOKIE_NAME, encryptedGhToken, {
          maxAge: SESSION_TTL_SECONDS,
          httpOnly: true,
          secure: isProd(),
          sameSite: 'Lax'
        })
      ]
      res.setHeader('Set-Cookie', setCookies)

      const target = hasInstall
        ? `${appUrl}/dashboard${refMessage ? '?' + refMessage.slice(1) : ''}`
        : `${appUrl}/dashboard?pending_install=true&app=${encodeURIComponent(appName)}${refMessage}`
      return res.redirect(validateRedirectUrl(target, `${appUrl}/dashboard`))
    } catch (err: any) {
      logger.error(`Auth Callback Error: ${err.message}`)
      res.setHeader('Set-Cookie', clearStateCookie)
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
      const result = await db.query('SELECT * FROM users WHERE github_id = $1', [session.githubId])
      if (result.rowCount === 0) {
        return res.status(401).json({authenticated: false, user: null})
      }

      let row = result.rows[0]

      // Opportunistic plan expiry / queued_plan promotion
      if (row.plan_expires_at && new Date(row.plan_expires_at) <= new Date() && row.plan !== 'free') {
        if (row.queued_plan) {
          const nextPlan = row.queued_plan
          const cap = PLAN_LIMITS[nextPlan as keyof typeof PLAN_LIMITS] ?? PLAN_LIMITS.free
          const promoted = await db.query(
            `UPDATE users
             SET plan = $1, queued_plan = NULL, plan_started_at = NOW(),
                 plan_expires_at = NOW() + INTERVAL '30 days',
                 usage_limit_cap = $2, updated_at = NOW()
             WHERE github_id = $3
             RETURNING *`,
            [nextPlan, cap, session.githubId]
          )
          row = promoted.rows[0]
        } else {
          const downgraded = await db.query(
            `UPDATE users
             SET plan = 'free', subscription_id = NULL, subscription_provider = NULL,
                 usage_limit_cap = $1, updated_at = NOW()
             WHERE github_id = $2
             RETURNING *`,
            [PLAN_LIMITS.free, session.githubId]
          )
          row = downgraded.rows[0]
        }
      }

      return res.json({authenticated: true, user: formatUserResponse(row)})
    } catch (err: any) {
      logger.error(`Auth User Error: ${err.message}`)
      return res.status(500).json({error: 'Internal Server Error'})
    }
  })
}
