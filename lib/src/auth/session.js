"use strict";
/**
 * PRIX Signed Session & Security Utilities
 *
 * Replaces the old unsigned `github_user` JSON cookie with an HMAC-SHA256
 * signed token verified via `crypto.timingSafeEqual`.
 *
 * Cookie flags: HttpOnly, SameSite=Lax, Path=/, Secure (in production).
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.AFFILIATE_TTL_SECONDS = exports.OAUTH_STATE_TTL_SECONDS = exports.SESSION_TTL_SECONDS = exports.AFFILIATE_COOKIE_NAME = exports.OAUTH_STATE_COOKIE_NAME = exports.SESSION_COOKIE_NAME = void 0;
exports.timingSafeCompare = timingSafeCompare;
exports.signSessionToken = signSessionToken;
exports.verifySessionToken = verifySessionToken;
exports.encryptSecretCookie = encryptSecretCookie;
exports.decryptSecretCookie = decryptSecretCookie;
exports.parseCookies = parseCookies;
exports.serializeCookie = serializeCookie;
exports.generateOAuthState = generateOAuthState;
exports.hashIP = hashIP;
exports.generateAffiliateCode = generateAffiliateCode;
exports.getSessionFromRequest = getSessionFromRequest;
exports.isProd = isProd;
const crypto = __importStar(require("crypto"));
exports.SESSION_COOKIE_NAME = 'prix_session';
exports.OAUTH_STATE_COOKIE_NAME = 'prix_oauth_state';
exports.AFFILIATE_COOKIE_NAME = 'prix_aff';
exports.SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
exports.OAUTH_STATE_TTL_SECONDS = 10 * 60; // 10 minutes
exports.AFFILIATE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
/**
 * Constant-time string comparison using SHA-256 digests so lengths never leak.
 */
function timingSafeCompare(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string')
        return false;
    const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
    const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
    return crypto.timingSafeEqual(digestA, digestB);
}
function getSessionSecret(explicitSecret) {
    const secret = explicitSecret ?? process.env.SESSION_SECRET;
    if (secret && secret.length >= 16) {
        return secret;
    }
    if (process.env.NODE_ENV === 'production') {
        throw new Error('SESSION_SECRET must be set (min 16 chars) in production.');
    }
    throw new Error('SESSION_SECRET is required to sign or verify session tokens.');
}
function base64UrlEncode(input) {
    return Buffer.from(input)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}
function base64UrlDecode(input) {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    return Buffer.from(padded, 'base64').toString('utf8');
}
function signSessionToken(user, options) {
    const secret = getSessionSecret(options?.secret);
    const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
    const ttl = options?.ttlSeconds ?? exports.SESSION_TTL_SECONDS;
    const payload = {
        githubId: user.githubId,
        username: user.username.substring(0, 100),
        iat: nowSec,
        exp: nowSec + ttl
    };
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const sig = crypto
        .createHmac('sha256', secret)
        .update(encodedPayload)
        .digest();
    return `${encodedPayload}.${base64UrlEncode(sig)}`;
}
function verifySessionToken(token, options) {
    if (!token || typeof token !== 'string')
        return null;
    const parts = token.split('.');
    if (parts.length !== 2)
        return null;
    const [encodedPayload, encodedSig] = parts;
    if (!encodedPayload || !encodedSig)
        return null;
    let secret;
    try {
        secret = getSessionSecret(options?.secret);
    }
    catch {
        return null;
    }
    const expectedSig = base64UrlEncode(crypto.createHmac('sha256', secret).update(encodedPayload).digest());
    if (!timingSafeCompare(encodedSig, expectedSig)) {
        return null;
    }
    try {
        const parsed = JSON.parse(base64UrlDecode(encodedPayload));
        if (typeof parsed.githubId !== 'number' ||
            !Number.isInteger(parsed.githubId) ||
            parsed.githubId <= 0 ||
            typeof parsed.username !== 'string' ||
            typeof parsed.exp !== 'number' ||
            typeof parsed.iat !== 'number') {
            return null;
        }
        const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
        if (parsed.exp <= nowSec) {
            return null;
        }
        return parsed;
    }
    catch {
        return null;
    }
}
function encryptSecretCookie(plaintext, options) {
    const secret = getSessionSecret(options?.secret);
    const key = crypto.createHash('sha256').update(`enc:${secret}`).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${base64UrlEncode(iv)}.${base64UrlEncode(tag)}.${base64UrlEncode(encrypted)}`;
}
function decryptSecretCookie(token, options) {
    if (!token || typeof token !== 'string')
        return null;
    const parts = token.split('.');
    if (parts.length !== 3)
        return null;
    try {
        const secret = getSessionSecret(options?.secret);
        const key = crypto.createHash('sha256').update(`enc:${secret}`).digest();
        const iv = Buffer.from(base64UrlDecode(parts[0]), 'latin1');
        const ivBuf = Buffer.from(parts[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        const tagBuf = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        const dataBuf = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        void iv;
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
        decipher.setAuthTag(tagBuf);
        return Buffer.concat([decipher.update(dataBuf), decipher.final()]).toString('utf8');
    }
    catch {
        return null;
    }
}
function parseCookies(cookieHeader) {
    const result = {};
    if (!cookieHeader)
        return result;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0)
            continue;
        const key = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        try {
            result[key] = decodeURIComponent(val);
        }
        catch {
            result[key] = val;
        }
    }
    return result;
}
function serializeCookie(name, value, opts = {}) {
    const segments = [`${name}=${encodeURIComponent(value)}`];
    segments.push(`Path=${opts.path ?? '/'}`);
    if (typeof opts.maxAge === 'number') {
        segments.push(`Max-Age=${Math.floor(opts.maxAge)}`);
    }
    if (opts.domain) {
        segments.push(`Domain=${opts.domain}`);
    }
    if (opts.httpOnly !== false) {
        segments.push('HttpOnly');
    }
    if (opts.secure) {
        segments.push('Secure');
    }
    segments.push(`SameSite=${opts.sameSite ?? 'Lax'}`);
    return segments.join('; ');
}
function generateOAuthState() {
    return crypto.randomBytes(32).toString('hex');
}
function hashIP(ip, explicitSalt) {
    const salt = explicitSalt ?? process.env.IP_SALT;
    if (!salt) {
        throw new Error('IP_SALT must be configured for privacy-preserving IP hashing.');
    }
    return crypto
        .createHash('sha256')
        .update(`${ip}:${salt}`, 'utf8')
        .digest('hex')
        .slice(0, 32);
}
function generateAffiliateCode(username) {
    const clean = username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
    const rand = crypto.randomBytes(4).toString('base64url').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 4);
    const code = `${clean}${rand}`;
    return code.length >= 6 ? code : code.padEnd(6, 'x');
}
function getSessionFromRequest(req) {
    const headers = req.headers || {};
    const headerToken = headers['x-prix-session'];
    if (typeof headerToken === 'string' && headerToken.length > 0) {
        const parsed = verifySessionToken(headerToken);
        if (parsed)
            return parsed;
    }
    const cookies = parseCookies(headers.cookie);
    return verifySessionToken(cookies[exports.SESSION_COOKIE_NAME]);
}
function isProd() {
    return process.env.NODE_ENV === 'production';
}
//# sourceMappingURL=session.js.map