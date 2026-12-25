"use strict";
/**
 * Deep Security & Logic Test Suite for PRIX Backend Auth, Sessions & Billing
 *
 * Covers every Critical/High vulnerability identified in the security audit:
 *   - Signed session cookies (forged, tampered, expired, wrong secret)
 *   - AES-256-GCM encrypted GitHub token cookies
 *   - Constant-time string comparison
 *   - Razorpay payment & webhook HMAC verification
 *   - GitHub webhook SHA-256 verification
 *   - Upgrade eligibility guard (blocks free/pro from upgrade price)
 *   - Subscription ownership guard (blocks IDOR hijacking)
 *   - Plan ID verification (blocks starter -> pro spoofing)
 *   - Open redirect allowlist validation
 *   - Unified PLAN_LIMITS consistency
 *   - IP hashing with required salt
 *   - requirePrixApiAuth fail-closed behavior in production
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
jest.mock('../mount', () => ({
    handleMount: jest.fn(),
    createInstallationOctokit: jest.fn()
}));
const crypto = __importStar(require("crypto"));
const session_1 = require("./session");
const constants_1 = require("../billing/constants");
const security_1 = require("../billing/security");
const api_1 = require("../routes/api");
const TEST_SECRET = 'super-secret-test-signing-key-32-chars!!';
describe('Session & Cookie Security', () => {
    it('signs and verifies a valid session token', () => {
        const token = (0, session_1.signSessionToken)({ githubId: 12345, username: 'octocat' }, { secret: TEST_SECRET });
        const payload = (0, session_1.verifySessionToken)(token, { secret: TEST_SECRET });
        expect(payload).not.toBeNull();
        expect(payload?.githubId).toBe(12345);
        expect(payload?.username).toBe('octocat');
    });
    it('rejects forged unsigned JSON cookies (old account takeover vector)', () => {
        const forged = JSON.stringify({ id: 99999, login: 'admin' });
        expect((0, session_1.verifySessionToken)(forged, { secret: TEST_SECRET })).toBeNull();
    });
    it('rejects tampered payloads even with original signature', () => {
        const token = (0, session_1.signSessionToken)({ githubId: 12345, username: 'octocat' }, { secret: TEST_SECRET });
        const [, sig] = token.split('.');
        const evilPayload = Buffer.from(JSON.stringify({ githubId: 99999, username: 'victim', iat: 1, exp: 9999999999 })).toString('base64url');
        expect((0, session_1.verifySessionToken)(`${evilPayload}.${sig}`, { secret: TEST_SECRET })).toBeNull();
    });
    it('rejects tokens signed with a different secret', () => {
        const token = (0, session_1.signSessionToken)({ githubId: 12345, username: 'octocat' }, { secret: TEST_SECRET });
        expect((0, session_1.verifySessionToken)(token, { secret: 'another-secret-key-at-least-16-chars' })).toBeNull();
    });
    it('rejects expired tokens', () => {
        const now = 1_700_000_000_000;
        const token = (0, session_1.signSessionToken)({ githubId: 12345, username: 'octocat' }, { secret: TEST_SECRET, ttlSeconds: 60, nowMs: now });
        expect((0, session_1.verifySessionToken)(token, { secret: TEST_SECRET, nowMs: now + 30_000 })).not.toBeNull();
        expect((0, session_1.verifySessionToken)(token, { secret: TEST_SECRET, nowMs: now + 61_000 })).toBeNull();
    });
    it('encrypts and decrypts GitHub token cookies with AES-256-GCM', () => {
        const raw = 'gho_fakeTokenForTesting12345';
        const enc = (0, session_1.encryptSecretCookie)(raw, { secret: TEST_SECRET });
        expect(enc).not.toContain(raw);
        expect((0, session_1.decryptSecretCookie)(enc, { secret: TEST_SECRET })).toBe(raw);
        // Tampering fails authentication tag check
        const tampered = enc.slice(0, -2) + (enc.endsWith('AA') ? 'BB' : 'AA');
        expect((0, session_1.decryptSecretCookie)(tampered, { secret: TEST_SECRET })).toBeNull();
    });
    it('serializes secure HttpOnly SameSite=Lax cookies and parses them cleanly', () => {
        const header = (0, session_1.serializeCookie)('prix_session', 'abc.def', {
            maxAge: 3600,
            httpOnly: true,
            secure: true,
            sameSite: 'Lax'
        });
        expect(header).toContain('HttpOnly');
        expect(header).toContain('Secure');
        expect(header).toContain('SameSite=Lax');
        expect((0, session_1.parseCookies)(header)).toMatchObject({ prix_session: 'abc.def' });
    });
    it('generates high-entropy OAuth state and deterministic salted IP hashes', () => {
        const s1 = (0, session_1.generateOAuthState)();
        const s2 = (0, session_1.generateOAuthState)();
        expect(s1).toHaveLength(64);
        expect(s1).not.toBe(s2);
        expect((0, session_1.hashIP)('1.2.3.4', 'salt-a')).toBe((0, session_1.hashIP)('1.2.3.4', 'salt-a'));
        expect((0, session_1.hashIP)('1.2.3.4', 'salt-a')).not.toBe((0, session_1.hashIP)('1.2.3.4', 'salt-b'));
        expect(() => (0, session_1.hashIP)('1.2.3.4', '')).toThrow();
    });
    it('generates clean affiliate codes', () => {
        const code = (0, session_1.generateAffiliateCode)('Octo_Cat-99');
        expect(code.length).toBeGreaterThanOrEqual(6);
        expect(code).toMatch(/^[a-z0-9]+$/);
    });
    it('compares strings in constant time', () => {
        expect((0, session_1.timingSafeCompare)('match-value', 'match-value')).toBe(true);
        expect((0, session_1.timingSafeCompare)('match-value', 'other-value')).toBe(false);
        expect((0, session_1.timingSafeCompare)('short', 'much-longer-string')).toBe(false);
    });
});
describe('Payment, Webhook & Authorization Guards', () => {
    it('verifies Razorpay payment signatures correctly', () => {
        const secret = 'rzp_test_secret_123';
        const valid = crypto
            .createHmac('sha256', secret)
            .update('pay_111|sub_222')
            .digest('hex');
        expect((0, security_1.verifyRazorpayPaymentSignature)('pay_111', 'sub_222', valid, secret)).toBe(true);
        expect((0, security_1.verifyRazorpayPaymentSignature)('pay_111', 'sub_333', valid, secret)).toBe(false);
        expect((0, security_1.verifyRazorpayPaymentSignature)('pay_111', 'sub_222', 'bad_sig', secret)).toBe(false);
        expect((0, security_1.verifyRazorpayPaymentSignature)('pay_111', 'sub_222', valid, '')).toBe(false);
    });
    it('verifies Razorpay one-time order upgrade signatures (order_id|payment_id)', () => {
        const secret = 'rzp_test_secret_456';
        const valid = crypto
            .createHmac('sha256', secret)
            .update('order_999|pay_888')
            .digest('hex');
        expect((0, security_1.verifyRazorpayOrderPaymentSignature)('order_999', 'pay_888', valid, secret)).toBe(true);
        // Wrong order of operands must fail
        expect((0, security_1.verifyRazorpayOrderPaymentSignature)('pay_888', 'order_999', valid, secret)).toBe(false);
        expect((0, security_1.verifyRazorpayOrderPaymentSignature)('order_999', 'pay_888', 'invalid', secret)).toBe(false);
        expect((0, security_1.verifyRazorpayOrderPaymentSignature)('order_999', 'pay_888', valid, '')).toBe(false);
    });
    it('recognizes all 4 paid tiers so webhook renewals never downgrade pro_plus or team', () => {
        expect((0, constants_1.isValidPaidPlan)('starter')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('pro')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('pro_plus')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('team')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('free')).toBe(false);
        expect((0, constants_1.isValidPaidPlan)('enterprise')).toBe(false);
    });
    it('verifies Razorpay webhook HMAC signatures', () => {
        const secret = 'whsec_test_123';
        const raw = JSON.stringify({ event: 'subscription.charged' });
        const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
        expect((0, security_1.verifyRazorpayWebhookSignature)(raw, sig, secret)).toBe(true);
        expect((0, security_1.verifyRazorpayWebhookSignature)(raw + ' ', sig, secret)).toBe(false);
    });
    it('verifies GitHub webhook SHA-256 signatures', () => {
        const secret = 'gh_whsec_123';
        const raw = '{"action":"deleted"}';
        const sig = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
        expect((0, security_1.verifyGithubWebhookSignature)(raw, sig, secret)).toBe(true);
        expect((0, security_1.verifyGithubWebhookSignature)(raw, 'sha256=wrong', secret)).toBe(false);
        expect((0, security_1.verifyGithubWebhookSignature)(raw, 'md5=invalid', secret)).toBe(false);
    });
    it('blocks free and pro users from Starter -> Pro upgrade pricing bypass', () => {
        expect((0, security_1.assertUpgradeEligible)('starter').ok).toBe(true);
        expect((0, security_1.assertUpgradeEligible)('free').ok).toBe(false);
        expect((0, security_1.assertUpgradeEligible)('pro').ok).toBe(false);
        expect((0, security_1.assertUpgradeEligible)('').ok).toBe(false);
    });
    it('blocks subscription hijacking (IDOR) via ownership check', () => {
        expect((0, security_1.assertSubscriptionOwnership)('12345', 12345).ok).toBe(true);
        expect((0, security_1.assertSubscriptionOwnership)(12345, 12345).ok).toBe(true);
        expect((0, security_1.assertSubscriptionOwnership)('99999', 12345).ok).toBe(false);
        expect((0, security_1.assertSubscriptionOwnership)(undefined, 12345).ok).toBe(false);
    });
    it('blocks plan spoofing via plan_id match check', () => {
        expect((0, security_1.assertPlanMatches)('plan_starter_1', 'plan_starter_1').ok).toBe(true);
        expect((0, security_1.assertPlanMatches)('plan_pro_1', 'plan_starter_1').ok).toBe(false);
        expect((0, security_1.assertPlanMatches)(null, 'plan_starter_1').ok).toBe(false);
    });
    it('blocks open redirects via origin allowlist', () => {
        const fallback = 'https://www.prixai.xyz/checkout/success';
        const allow = ['https://www.prixai.xyz', 'http://localhost:3000'];
        expect((0, constants_1.validateRedirectUrl)('https://www.prixai.xyz/dashboard?refresh=true', fallback, allow)).toBe('https://www.prixai.xyz/dashboard?refresh=true');
        expect((0, constants_1.validateRedirectUrl)('https://evil.example/phish', fallback, allow)).toBe(fallback);
        expect((0, constants_1.validateRedirectUrl)('javascript:alert(1)', fallback, allow)).toBe(fallback);
    });
    it('uses unified 30%-cap PLAN_LIMITS and validates plans/regions', () => {
        expect(constants_1.PLAN_LIMITS).toEqual({
            free: 30,
            starter: 450,
            pro: 1000,
            pro_plus: 1500,
            team: 3000
        });
        expect((0, constants_1.getLimitForPlan)('starter')).toBe(450);
        expect((0, constants_1.getLimitForPlan)('pro')).toBe(1000);
        expect((0, constants_1.getLimitForPlan)('pro_plus')).toBe(1500);
        expect((0, constants_1.getLimitForPlan)('team')).toBe(3000);
        expect((0, constants_1.getLimitForPlan)('unknown')).toBe(30);
        expect((0, constants_1.isValidPaidPlan)('starter')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('pro')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('pro_plus')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('team')).toBe(true);
        expect((0, constants_1.isValidPaidPlan)('free')).toBe(false);
        expect((0, constants_1.isValidRegion)('IN')).toBe(true);
        expect((0, constants_1.isValidRegion)('XX')).toBe(false);
        expect(constants_1.PRICING.US.starter.price).toBe(299);
        expect(constants_1.PRICING.US.pro.price).toBe(599);
        expect(constants_1.PRICING.US.pro_plus.price).toBe(899);
        expect(constants_1.PRICING.US.team.price).toBe(1900);
        expect(constants_1.UPGRADE_PRICE_CENTS.US).toBe(300);
    });
});
describe('requirePrixApiAuth Middleware', () => {
    const originalEnv = { ...process.env };
    afterEach(() => {
        process.env = { ...originalEnv };
    });
    it('fails closed in production when PRIX_API_SECRET is missing', () => {
        delete process.env.PRIX_API_SECRET;
        process.env.NODE_ENV = 'production';
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();
        (0, api_1.requirePrixApiAuth)({ headers: {} }, res, next);
        expect(res.status).toHaveBeenCalledWith(503);
        expect(next).not.toHaveBeenCalled();
    });
    it('rejects missing or wrong Bearer token', () => {
        process.env.PRIX_API_SECRET = 'shared-bff-secret-12345';
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();
        (0, api_1.requirePrixApiAuth)({ headers: { authorization: 'Bearer wrong' } }, res, next);
        expect(res.status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
    });
    it('allows matching Bearer token', () => {
        process.env.PRIX_API_SECRET = 'shared-bff-secret-12345';
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();
        (0, api_1.requirePrixApiAuth)({ headers: { authorization: 'Bearer shared-bff-secret-12345' } }, res, next);
        expect(next).toHaveBeenCalledTimes(1);
    });
});
//# sourceMappingURL=security-audit.test.js.map