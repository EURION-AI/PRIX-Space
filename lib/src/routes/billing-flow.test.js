"use strict";
/**
 * Deep Security & Logic Integration Tests for Billing Routes
 *
 * Tests auth walls, IDOR blocks, plan spoofing, upgrade eligibility,
 * webhook HMAC & idempotency, pro_plus/team renewal regression,
 * open-redirect protection, and single-flight PayPal token caching.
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
const mockDbQuery = jest.fn();
const mockClientQuery = jest.fn();
const mockClientRelease = jest.fn();
const mockConnect = jest.fn(async () => ({
    query: mockClientQuery,
    release: mockClientRelease
}));
jest.mock('../supabase', () => ({
    db: {
        query: (...args) => mockDbQuery(...args),
        getPool: () => ({ connect: mockConnect })
    }
}));
const crypto = __importStar(require("crypto"));
const billing_1 = require("./billing");
const paypal_1 = require("../billing/paypal");
const session_1 = require("../auth/session");
function createMockRouter() {
    const routes = new Map();
    return {
        get: (path, handler) => routes.set(`GET ${path}`, handler),
        post: (path, handler) => routes.set(`POST ${path}`, handler),
        call: async (method, path, reqOverrides = {}) => {
            const handler = routes.get(`${method} ${path}`);
            if (!handler)
                throw new Error(`Route not registered: ${method} ${path}`);
            const res = {
                statusCode: 200,
                body: undefined,
                status(code) {
                    this.statusCode = code;
                    return this;
                },
                json(payload) {
                    this.body = payload;
                    return this;
                }
            };
            await handler({ headers: {}, query: {}, body: {}, ...reqOverrides }, res);
            return res;
        }
    };
}
const TEST_SECRET = 'test-billing-signing-secret-32-chars!!';
const RZP_SECRET = 'rzp_secret_for_tests';
const RZP_WEBHOOK_SECRET = 'rzp_whsec_for_tests';
const originalEnv = process.env;
const originalFetch = global.fetch;
function authCookie(githubId = 777, username = 'buyer') {
    const tok = (0, session_1.signSessionToken)({ githubId, username }, { secret: TEST_SECRET });
    return { cookie: `${session_1.SESSION_COOKIE_NAME}=${tok}` };
}
beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
        ...originalEnv,
        SESSION_SECRET: TEST_SECRET,
        RAZORPAY_KEY_ID: 'rzp_test_id',
        RAZORPAY_KEY_SECRET: RZP_SECRET,
        RAZORPAY_WEBHOOK_SECRET: RZP_WEBHOOK_SECRET,
        PAYPAL_CLIENT_ID: 'pp_test_id',
        PAYPAL_CLIENT_SECRET: 'pp_test_secret',
        PAYPAL_SANDBOX: 'true',
        APP_URL: 'https://www.prixai.xyz',
        NODE_ENV: 'test'
    };
});
afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
});
describe('Billing Security & Logic Guarantees', () => {
    const logger = { error: jest.fn() };
    it('rejects ALL unauthenticated billing mutation requests with 401', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        const fetchSpy = jest.fn();
        global.fetch = fetchSpy;
        const protectedRoutes = [
            '/razorpay/checkout',
            '/razorpay/verify-payment',
            '/razorpay/verify-upgrade',
            '/razorpay/cancel-subscription',
            '/paypal/checkout',
            '/paypal/verify-payment',
            '/paypal/capture-upgrade',
            '/paypal/cancel-subscription',
            '/subscription/upgrade'
        ];
        const results = await Promise.all(protectedRoutes.map(r => router.call('POST', r)));
        for (const r of results) {
            expect(r.statusCode).toBe(401);
        }
        expect(fetchSpy).not.toHaveBeenCalled();
    });
    it('blocks IDOR and plan spoofing on Razorpay verify-payment', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        const sig = crypto.createHmac('sha256', RZP_SECRET).update('pay_1|sub_1').digest('hex');
        // Case 1: valid HMAC, but subscription belongs to ANOTHER user (999 !== 777)
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ id: 'sub_1', plan_id: 'plan_team', notes: { userId: '999' } })
        }));
        const idorRes = await router.call('POST', '/razorpay/verify-payment', {
            headers: authCookie(777),
            body: {
                razorpay_payment_id: 'pay_1',
                razorpay_subscription_id: 'sub_1',
                razorpay_signature: sig,
                plan: 'team',
                region: 'IN'
            }
        });
        expect(idorRes.statusCode).toBe(403);
        // Case 2: owner matches, but client claims `team` while Razorpay sub is `starter`
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ id: 'sub_1', plan_id: 'plan_starter', notes: { userId: '777' } })
        }));
        mockDbQuery.mockResolvedValueOnce({
            rowCount: 1,
            rows: [{ razorpay_plan_id: 'plan_team', amount: 159900, currency: 'INR' }]
        });
        const spoofRes = await router.call('POST', '/razorpay/verify-payment', {
            headers: authCookie(777),
            body: {
                razorpay_payment_id: 'pay_1',
                razorpay_subscription_id: 'sub_1',
                razorpay_signature: sig,
                plan: 'team',
                region: 'IN'
            }
        });
        expect(spoofRes.statusCode).toBe(400);
    });
    it('blocks non-Starter users from discounted Starter -> Pro upgrade pricing', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        for (const plan of ['free', 'pro', 'pro_plus', 'team']) {
            mockDbQuery.mockResolvedValueOnce({
                rowCount: 1,
                rows: [{ plan, subscription_id: 'sub_x', subscription_provider: 'razorpay' }]
            });
            const res = await router.call('POST', '/subscription/upgrade', {
                headers: authCookie(777),
                body: { region: 'US' }
            });
            expect(res.statusCode).toBe(403);
        }
    });
    it('blocks PayPal capture-upgrade IDOR and non-upgrade orders BEFORE calling /capture', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        const fetchMock = jest.fn(async (url, opts) => {
            if (url.includes('/v1/oauth2/token')) {
                return { ok: true, status: 200, json: async () => ({ access_token: 'pp_tok', expires_in: 3600 }) };
            }
            if (url.includes('/v2/checkout/orders/ORDER_IDOR') && (!opts?.method || opts.method === 'GET')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        status: 'APPROVED',
                        purchase_units: [{ custom_id: JSON.stringify({ userId: 999, upgrade: 'starter_to_pro' }) }]
                    })
                };
            }
            if (url.includes('/v2/checkout/orders/ORDER_FAKE') && (!opts?.method || opts.method === 'GET')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        status: 'APPROVED',
                        purchase_units: [{ custom_id: JSON.stringify({ userId: 777, upgrade: 'something_else' }) }]
                    })
                };
            }
            throw new Error(`Unexpected call: ${url}`);
        });
        global.fetch = fetchMock;
        const idorRes = await router.call('POST', '/paypal/capture-upgrade', {
            headers: authCookie(777),
            body: { orderId: 'ORDER_IDOR' }
        });
        expect(idorRes.statusCode).toBe(403);
        const fakeRes = await router.call('POST', '/paypal/capture-upgrade', {
            headers: authCookie(777),
            body: { orderId: 'ORDER_FAKE' }
        });
        expect(fakeRes.statusCode).toBe(400);
        // Ensure /capture was NEVER invoked for either attack
        const captureCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/capture'));
        expect(captureCalls).toHaveLength(0);
    });
    it('rejects Razorpay webhooks with bad HMAC, deduplicates replays, and preserves pro_plus/team on renewal', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        const payload = {
            event: 'subscription.charged',
            payload: {
                payment: { entity: { id: 'pay_renew_1', amount: 159900, currency: 'INR' } },
                subscription: { entity: { id: 'sub_team_1', notes: { userId: '777', plan: 'team' } } }
            }
        };
        const rawBody = Buffer.from(JSON.stringify(payload));
        const validSig = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(rawBody).digest('hex');
        // Bad HMAC -> 401
        const badRes = await router.call('POST', '/razorpay/webhook', {
            headers: { 'x-razorpay-signature': 'deadbeef' },
            rawBody,
            body: payload
        });
        expect(badRes.statusCode).toBe(401);
        // First delivery -> preserves `team` (regression test against old starter downgrade!)
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO processed_webhooks'))
                return { rowCount: 1, rows: [{ event_id: 'e1' }] };
            return { rowCount: 1, rows: [] };
        });
        const okRes = await router.call('POST', '/razorpay/webhook', {
            headers: { 'x-razorpay-signature': validSig },
            rawBody,
            body: payload
        });
        expect(okRes.statusCode).toBe(200);
        expect(okRes.body.received).toBe(true);
        const updateCall = mockClientQuery.mock.calls.find(c => String(c[0]).includes('UPDATE users'));
        expect(updateCall?.[1]?.[0]).toBe('team');
        // Duplicate replay -> short-circuits cleanly
        mockClientQuery.mockClear();
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO processed_webhooks'))
                return { rowCount: 0, rows: [] };
            return { rowCount: 1, rows: [] };
        });
        const dupRes = await router.call('POST', '/razorpay/webhook', {
            headers: { 'x-razorpay-signature': validSig },
            rawBody,
            body: payload
        });
        expect(dupRes.statusCode).toBe(200);
        expect(dupRes.body.duplicate).toBe(true);
        expect(mockClientQuery.mock.calls.some(c => String(c[0]).includes('UPDATE users'))).toBe(false);
    });
    it('prevents cross-provider cancel (PayPal user cannot cancel via Razorpay endpoint)', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        mockDbQuery.mockResolvedValueOnce({
            rowCount: 1,
            rows: [{ subscription_id: 'I-PP123', subscription_provider: 'paypal' }]
        });
        const res = await router.call('POST', '/razorpay/cancel-subscription', {
            headers: authCookie(777)
        });
        expect(res.statusCode).toBe(400);
    });
    it('sanitizes malicious open-redirect returnUrl/cancelUrl in PayPal checkout', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ paypal_plan_id: 'P-123' }] });
        let capturedBody = null;
        global.fetch = jest.fn(async (url, opts) => {
            if (url.includes('/v1/oauth2/token')) {
                return { ok: true, status: 200, json: async () => ({ access_token: 'pp_tok', expires_in: 3600 }) };
            }
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 201,
                json: async () => ({ id: 'I-SUB', links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/approve' }] })
            };
        });
        const res = await router.call('POST', '/paypal/checkout', {
            headers: authCookie(777),
            body: {
                plan: 'pro',
                region: 'US',
                returnUrl: 'https://evil-phish.com/steal',
                cancelUrl: 'javascript:alert(1)'
            }
        });
        expect(res.statusCode).toBe(200);
        expect(capturedBody.application_context.return_url).toBe('https://www.prixai.xyz/checkout/success?plan=pro&region=US');
        expect(capturedBody.application_context.cancel_url).toBe('https://www.prixai.xyz/checkout/cancel');
    });
    it('deduplicates concurrent PayPal OAuth token requests with single-flight caching', async () => {
        // Isolate module state so previous cached token doesn't mask the concurrency test
        jest.resetModules();
        const freshPaypal = require('../billing/paypal');
        let tokenHits = 0;
        global.fetch = jest.fn(async () => {
            tokenHits++;
            await new Promise(r => setTimeout(r, 15));
            return { ok: true, status: 200, json: async () => ({ access_token: 'dedup_tok', expires_in: 3600 }) };
        });
        const tokens = await Promise.all(Array.from({ length: 10 }, () => freshPaypal.getPayPalToken()));
        expect(tokenHits).toBe(1);
        expect(tokens.every((t) => t === 'dedup_tok')).toBe(true);
        void paypal_1.getPayPalToken;
    });
});
//# sourceMappingURL=billing-flow.test.js.map