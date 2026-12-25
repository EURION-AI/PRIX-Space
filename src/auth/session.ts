/**
 * PRIX Signed Session & Security Utilities
 *
 * Replaces the old unsigned `github_user` JSON cookie with an HMAC-SHA256
 * signed token verified via `crypto.timingSafeEqual`.
 *
 * Cookie flags: HttpOnly, SameSite=Lax, Path=/, Secure (in production).
 */

import * as crypto from 'crypto'

export const SESSION_COOKIE_NAME = 'prix_session'
export const OAUTH_STATE_COOKIE_NAME = 'prix_oauth_state'
export const AFFILIATE_COOKIE_NAME = 'prix_aff'

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60 // 7 days
export const OAUTH_STATE_TTL_SECONDS = 10 * 60 // 10 minutes
export const AFFILIATE_TTL_SECONDS = 30 * 24 * 60 * 60 // 30 days

export interface SessionPayload {
  githubId: number
  username: string
  /** Optional GitHub OAuth access token encrypted in the signed payload is avoided; kept server-side or in separate encrypted cookie */
  iat: number
  exp: number
}

/**
 * Constant-time string comparison using SHA-256 digests so lengths never leak.
 */
export function timingSafeCompare(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest()
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest()
  return crypto.timingSafeEqual(digestA, digestB)
}

function getSessionSecret(explicitSecret?: string): string {
  const secret = explicitSecret ?? process.env.SESSION_SECRET
  if (secret && secret.length >= 16) {
    return secret
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET must be set (min 16 chars) in production.')
  }
  throw new Error('SESSION_SECRET is required to sign or verify session tokens.')
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function base64UrlDecode(input: string): string {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  return Buffer.from(padded, 'base64').toString('utf8')
}

export function signSessionToken(
  user: {githubId: number; username: string},
  options?: {secret?: string; ttlSeconds?: number; nowMs?: number}
): string {
  const secret = getSessionSecret(options?.secret)
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000)
  const ttl = options?.ttlSeconds ?? SESSION_TTL_SECONDS
  const payload: SessionPayload = {
    githubId: user.githubId,
    username: user.username.substring(0, 100),
    iat: nowSec,
    exp: nowSec + ttl
  }
  const encodedPayload = base64UrlEncode(JSON.stringify(payload))
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload)
    .digest()
  return `${encodedPayload}.${base64UrlEncode(sig)}`
}

export function verifySessionToken(
  token: string | undefined | null,
  options?: {secret?: string; nowMs?: number}
): SessionPayload | null {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [encodedPayload, encodedSig] = parts
  if (!encodedPayload || !encodedSig) return null

  let secret: string
  try {
    secret = getSessionSecret(options?.secret)
  } catch {
    return null
  }

  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(encodedPayload).digest()
  )
  if (!timingSafeCompare(encodedSig, expectedSig)) {
    return null
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(encodedPayload)) as Partial<SessionPayload>
    if (
      typeof parsed.githubId !== 'number' ||
      !Number.isInteger(parsed.githubId) ||
      parsed.githubId <= 0 ||
      typeof parsed.username !== 'string' ||
      typeof parsed.exp !== 'number' ||
      typeof parsed.iat !== 'number'
    ) {
      return null
    }
    const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000)
    if (parsed.exp <= nowSec) {
      return null
    }
    return parsed as SessionPayload
  } catch {
    return null
  }
}

export function encryptSecretCookie(
  plaintext: string,
  options?: {secret?: string}
): string {
  const secret = getSessionSecret(options?.secret)
  const key = crypto.createHash('sha256').update(`enc:${secret}`).digest()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${base64UrlEncode(iv)}.${base64UrlEncode(tag)}.${base64UrlEncode(encrypted)}`
}

export function decryptSecretCookie(
  token: string | undefined | null,
  options?: {secret?: string}
): string | null {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const secret = getSessionSecret(options?.secret)
    const key = crypto.createHash('sha256').update(`enc:${secret}`).digest()
    const iv = Buffer.from(base64UrlDecode(parts[0]), 'latin1')
    const ivBuf = Buffer.from(parts[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    const tagBuf = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    const dataBuf = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    void iv
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf)
    decipher.setAuthTag(tagBuf)
    return Buffer.concat([decipher.update(dataBuf), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!cookieHeader) return result
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    try {
      result[key] = decodeURIComponent(val)
    } catch {
      result[key] = val
    }
  }
  return result
}

export interface CookieOptions {
  maxAge?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
  path?: string
  domain?: string
}

export function serializeCookie(name: string, value: string, opts: CookieOptions = {}): string {
  const segments = [`${name}=${encodeURIComponent(value)}`]
  segments.push(`Path=${opts.path ?? '/'}`)
  if (typeof opts.maxAge === 'number') {
    segments.push(`Max-Age=${Math.floor(opts.maxAge)}`)
  }
  if (opts.domain) {
    segments.push(`Domain=${opts.domain}`)
  }
  if (opts.httpOnly !== false) {
    segments.push('HttpOnly')
  }
  if (opts.secure) {
    segments.push('Secure')
  }
  segments.push(`SameSite=${opts.sameSite ?? 'Lax'}`)
  return segments.join('; ')
}

export function generateOAuthState(): string {
  return crypto.randomBytes(32).toString('hex')
}

export function hashIP(ip: string, explicitSalt?: string): string {
  const salt = explicitSalt ?? process.env.IP_SALT
  if (!salt) {
    throw new Error('IP_SALT must be configured for privacy-preserving IP hashing.')
  }
  return crypto
    .createHash('sha256')
    .update(`${ip}:${salt}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
}

export function generateAffiliateCode(username: string): string {
  const clean = username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6)
  const rand = crypto.randomBytes(4).toString('base64url').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 4)
  const code = `${clean}${rand}`
  return code.length >= 6 ? code : code.padEnd(6, 'x')
}

export function getSessionFromRequest(req: {headers?: Record<string, any>}): SessionPayload | null {
  const headers = req.headers || {}
  const headerToken = headers['x-prix-session']
  if (typeof headerToken === 'string' && headerToken.length > 0) {
    const parsed = verifySessionToken(headerToken)
    if (parsed) return parsed
  }
  const cookies = parseCookies(headers.cookie)
  return verifySessionToken(cookies[SESSION_COOKIE_NAME])
}

export function isProd(): boolean {
  return process.env.NODE_ENV === 'production'
}
