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
        mockDbQuery
            .mockResolvedValueOnce({ rowCount: 1, rows: [{ subscription_id: null, subscription_status: 'none', plan_expires_at: null }] })
            .mockResolvedValueOnce({ rowCount: 1, rows: [{ paypal_plan_id: 'P-123' }] });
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
    it('blocks double-billing (409) when active/paused/past_due, allows restart after cancel_at_period_end', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
        for (const status of ['active', 'paused', 'past_due']) {
            mockDbQuery.mockResolvedValueOnce({
                rowCount: 1,
                rows: [{ subscription_id: 'sub_live', subscription_status: status, plan_expires_at: future }]
            });
            const rzpRes = await router.call('POST', '/razorpay/checkout', {
                headers: authCookie(777),
                body: { plan: 'pro', region: 'IN' }
            });
            expect(rzpRes.statusCode).toBe(409);
            mockDbQuery.mockResolvedValueOnce({
                rowCount: 1,
                rows: [{ subscription_id: 'I-LIVE', subscription_status: status, plan_expires_at: future }]
            });
            const ppRes = await router.call('POST', '/paypal/checkout', {
                headers: authCookie(777),
                body: { plan: 'pro', region: 'US' }
            });
            expect(ppRes.statusCode).toBe(409);
        }
        // Allowed when cancel_at_period_end
        mockDbQuery
            .mockResolvedValueOnce({
            rowCount: 1,
            rows: [{ subscription_id: 'sub_old', subscription_status: 'cancel_at_period_end', plan_expires_at: future }]
        })
            .mockResolvedValueOnce({ rowCount: 1, rows: [{ razorpay_plan_id: 'plan_pro_in' }] });
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ id: 'sub_new' })
        }));
        const restartRes = await router.call('POST', '/razorpay/checkout', {
            headers: authCookie(777),
            body: { plan: 'pro', region: 'IN' }
        });
        expect(restartRes.statusCode).toBe(200);
        expect(restartRes.body.subscriptionId).toBe('sub_new');
    });
    it('uses unified idempotency key between verify-payment and subscription.charged webhook', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        const sig = crypto.createHmac('sha256', RZP_SECRET).update('pay_same|sub_same').digest('hex');
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ id: 'sub_same', plan_id: 'plan_pro_in', notes: { userId: '777', plan: 'pro' } })
        }));
        mockDbQuery.mockResolvedValueOnce({
            rowCount: 1,
            rows: [{ razorpay_plan_id: 'plan_pro_in', amount: 49900, currency: 'INR' }]
        });
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO processed_webhooks'))
                return { rowCount: 1, rows: [{ event_id: 'rzp_pay_pay_same' }] };
            return { rowCount: 1, rows: [] };
        });
        const verifyRes = await router.call('POST', '/razorpay/verify-payment', {
            headers: authCookie(777),
            body: {
                razorpay_payment_id: 'pay_same',
                razorpay_subscription_id: 'sub_same',
                razorpay_signature: sig,
                plan: 'pro',
                region: 'IN'
            }
        });
        expect(verifyRes.statusCode).toBe(200);
        const verifyInsert = mockClientQuery.mock.calls.find(c => String(c[0]).includes('INSERT INTO processed_webhooks'));
        expect(verifyInsert?.[1]?.[0]).toBe('rzp_pay_pay_same');
        // Now webhook arrives for the exact same payment -> must use IDENTICAL eventId
        mockClientQuery.mockClear();
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO processed_webhooks'))
                return { rowCount: 0, rows: [] };
            return { rowCount: 1, rows: [] };
        });
        const payload = {
            event: 'subscription.charged',
            payload: {
                payment: { entity: { id: 'pay_same', amount: 49900, currency: 'INR' } },
                subscription: { entity: { id: 'sub_same', notes: { userId: '777', plan: 'pro' } } }
            }
        };
        const rawBody = Buffer.from(JSON.stringify(payload));
        const whSig = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(rawBody).digest('hex');
        const whRes = await router.call('POST', '/razorpay/webhook', {
            headers: { 'x-razorpay-signature': whSig },
            rawBody,
            body: payload
        });
        expect(whRes.statusCode).toBe(200);
        expect(whRes.body.duplicate).toBe(true);
        const whInsert = mockClientQuery.mock.calls.find(c => String(c[0]).includes('INSERT INTO processed_webhooks'));
        expect(whInsert?.[1]?.[0]).toBe('rzp_pay_pay_same');
    });
    it('preserves upgraded Pro plan when old Starter Razorpay subscription renews', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        const future = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString();
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO processed_webhooks'))
                return { rowCount: 1, rows: [{ event_id: 'e1' }] };
            if (sql.includes('SELECT plan, plan_expires_at')) {
                return { rowCount: 1, rows: [{ plan: 'pro', plan_expires_at: future, subscription_id: 'sub_starter_old' }] };
            }
            return { rowCount: 1, rows: [] };
        });
        const payload = {
            event: 'subscription.charged',
            payload: {
                payment: { entity: { id: 'pay_upg_ren', amount: 24900, currency: 'INR' } },
                subscription: { entity: { id: 'sub_starter_old', notes: { userId: '777', plan: 'starter' } } }
            }
        };
        const rawBody = Buffer.from(JSON.stringify(payload));
        const whSig = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(rawBody).digest('hex');
        const res = await router.call('POST', '/razorpay/webhook', {
            headers: { 'x-razorpay-signature': whSig },
            rawBody,
            body: payload
        });
        expect(res.statusCode).toBe(200);
        const updateCall = mockClientQuery.mock.calls.find(c => String(c[0]).includes('UPDATE users'));
        expect(updateCall?.[1]?.[0]).toBe('pro');
    });
    it('handles Razorpay pause, resume, and cancel while retaining subscription_id for stale-webhook safety', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ status: 'paused' }) }));
        mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ subscription_id: 'sub_1', subscription_provider: 'razorpay' }] });
        mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] });
        const pauseRes = await router.call('POST', '/razorpay/pause-subscription', { headers: authCookie(777) });
        expect(pauseRes.statusCode).toBe(200);
        expect(pauseRes.body.status).toBe('paused');
        mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ subscription_id: 'sub_1', subscription_provider: 'razorpay' }] });
        mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] });
        const resumeRes = await router.call('POST', '/razorpay/resume-subscription', { headers: authCookie(777) });
        expect(resumeRes.statusCode).toBe(200);
        expect(resumeRes.body.status).toBe('active');
        mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ subscription_id: 'sub_1', subscription_provider: 'razorpay' }] });
        mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] });
        const cancelRes = await router.call('POST', '/razorpay/cancel-subscription', { headers: authCookie(777) });
        expect(cancelRes.statusCode).toBe(200);
        expect(cancelRes.body.status).toBe('cancel_at_period_end');
        const cancelSql = String(mockDbQuery.mock.calls[mockDbQuery.mock.calls.length - 1][0]);
        expect(cancelSql).not.toContain('subscription_id = NULL');
        expect(cancelSql).toContain('cancel_at_period_end = TRUE');
    });
    it('handles PayPal PAYMENT.SALE.COMPLETED renewal via billing_agreement_id lookup', async () => {
        const router = createMockRouter();
        (0, billing_1.registerBillingRoutes)(router, logger);
        process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-ID';
        global.fetch = jest.fn(async (url) => {
            if (url.includes('/v1/oauth2/token')) {
                return { ok: true, status: 200, json: async () => ({ access_token: 'pp_tok', expires_in: 3600 }) };
            }
            if (url.includes('/verify-webhook-signature')) {
                return { ok: true, status: 200, json: async () => ({ verification_status: 'SUCCESS' }) };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        const oldStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO processed_webhooks'))
                return { rowCount: 1, rows: [{ event_id: 'pp_sale_SALE1' }] };
            if (sql.includes('SELECT github_id FROM users WHERE subscription_id'))
                return { rowCount: 1, rows: [{ github_id: 777 }] };
            if (sql.includes('SELECT plan, plan_expires_at, plan_started_at')) {
                return { rowCount: 1, rows: [{ plan: 'pro_plus', plan_expires_at: nearExpiry, plan_started_at: oldStart }] };
            }
            return { rowCount: 1, rows: [] };
        });
        const res = await router.call('POST', '/paypal/webhook', {
            headers: {
                'paypal-transmission-id': 'tx1',
                'paypal-transmission-time': '2026-12-26T00:00:00Z',
                'paypal-cert-url': 'https://api.sandbox.paypal.com/cert',
                'paypal-auth-algo': 'SHA256withRSA',
                'paypal-transmission-sig': 'sig'
            },
            body: {
                id: 'EVT-1',
                event_type: 'PAYMENT.SALE.COMPLETED',
                resource: {
                    id: 'SALE1',
                    billing_agreement_id: 'I-SUB-777',
                    amount: { total: '8.99', currency: 'USD' }
                }
            }
        });
        expect(res.statusCode).toBe(200);
        const updateCall = mockClientQuery.mock.calls.find(c => String(c[0]).includes('UPDATE users'));
        expect(updateCall?.[1]?.[0]).toBe('pro_plus');
        const revCall = mockClientQuery.mock.calls.find(c => String(c[0]).includes('INSERT INTO revenue_events'));
        expect(revCall?.[1]?.[0]).toBe('subscription_renewed');
        expect(revCall?.[1]?.[1]).toBe(899);
    });
});
//# sourceMappingURL=billing-flow.test.js.map