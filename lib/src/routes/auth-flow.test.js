"use strict";
/**
 * Deep Security & Concurrency Integration Tests for Auth Routes
 *
 * Executes the real Express route handlers from `src/routes/auth.ts`
 * with mocked DB and GitHub OAuth fetch calls.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const mockQuery = jest.fn();
jest.mock('../supabase', () => ({
    db: {
        query: (...args) => mockQuery(...args),
        getPool: jest.fn()
    }
}));
const auth_1 = require("./auth");
const session_1 = require("../auth/session");
const constants_1 = require("../billing/constants");
function createMockRouter() {
    const routes = new Map();
    return {
        get: (path, handler) => routes.set(`GET ${path}`, handler),
        post: (path, handler) => routes.set(`POST ${path}`, handler),
        call: async (method, path, reqOverrides = {}) => {
            const handler = routes.get(`${method} ${path}`);
            if (!handler)
                throw new Error(`Route not registered: ${method} ${path}`);
            const headers = new Map();
            const res = {
                statusCode: 200,
                body: undefined,
                redirectUrl: undefined,
                setHeader: (k, v) => headers.set(k.toLowerCase(), v),
                getHeader: (k) => headers.get(k.toLowerCase()),
                status(code) {
                    this.statusCode = code;
                    return this;
                },
                json(payload) {
                    this.body = payload;
                    return this;
                },
                redirect(url) {
                    this.redirectUrl = url;
                    this.statusCode = 302;
                    return this;
                }
            };
            const req = { headers: {}, query: {}, body: {}, socket: { remoteAddress: '10.0.0.1' }, ...reqOverrides };
            await handler(req, res);
            return res;
        }
    };
}
const TEST_SECRET = 'test-auth-flow-signing-secret-32-bytes!';
const originalEnv = process.env;
const originalFetch = global.fetch;
beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
        ...originalEnv,
        SESSION_SECRET: TEST_SECRET,
        GITHUB_CLIENT_ID: 'gh_client_test',
        GITHUB_CLIENT_SECRET: 'gh_secret_test',
        APP_URL: 'https://www.prixai.xyz',
        IP_SALT: 'test-ip-salt-value',
        NODE_ENV: 'test'
    };
});
afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
});
describe('Auth Route Security & Concurrency Flows', () => {
    const logger = { error: jest.fn() };
    it('issues distinct HttpOnly state cookies for concurrent OAuth starts', async () => {
        const router = createMockRouter();
        (0, auth_1.registerAuthRoutes)(router, logger);
        const [r1, r2] = await Promise.all([
            router.call('GET', '/auth/github'),
            router.call('GET', '/auth/github')
        ]);
        const c1 = r1.getHeader('set-cookie');
        const c2 = r2.getHeader('set-cookie');
        expect(c1).toContain('HttpOnly');
        expect(c1).toContain('SameSite=Lax');
        const s1 = (0, session_1.parseCookies)(c1)[session_1.OAUTH_STATE_COOKIE_NAME];
        const s2 = (0, session_1.parseCookies)(c2)[session_1.OAUTH_STATE_COOKIE_NAME];
        expect(s1).toHaveLength(64);
        expect(s2).toHaveLength(64);
        expect(s1).not.toBe(s2);
    });
    it('blocks OAuth callback CSRF attacks with mismatched or missing state', async () => {
        const router = createMockRouter();
        (0, auth_1.registerAuthRoutes)(router, logger);
        const fetchSpy = jest.fn();
        global.fetch = fetchSpy;
        const rMissing = await router.call('GET', '/auth/callback', {
            query: { code: 'abc', state: 'attacker-state' },
            headers: {}
        });
        expect(rMissing.redirectUrl).toContain('error=invalid_state');
        const rMismatch = await router.call('GET', '/auth/callback', {
            query: { code: 'abc', state: 'wrong-state' },
            headers: { cookie: `${session_1.OAUTH_STATE_COOKIE_NAME}=expected-state` }
        });
        expect(rMismatch.redirectUrl).toContain('error=invalid_state');
        expect(fetchSpy).not.toHaveBeenCalled();
    });
    it('handles 2 different users signing up simultaneously with zero session clash', async () => {
        const router = createMockRouter();
        (0, auth_1.registerAuthRoutes)(router, logger);
        global.fetch = jest.fn(async (url, opts) => {
            if (url.includes('oauth/access_token')) {
                const body = JSON.parse(opts.body);
                return {
                    ok: true,
                    json: async () => ({ access_token: body.code === 'code_a' ? 'tok_alice' : 'tok_bob' })
                };
            }
            if (url.endsWith('/user')) {
                const isAlice = opts.headers.Authorization === 'Bearer tok_alice';
                return {
                    ok: true,
                    json: async () => ({
                        id: isAlice ? 101 : 202,
                        login: isAlice ? 'alice' : 'bob',
                        email: isAlice ? 'alice@example.com' : 'bob@example.com',
                        avatar_url: 'https://avatars.example.com/u'
                    })
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        mockQuery.mockImplementation(async (sql, params) => {
            if (sql.includes('INSERT INTO users')) {
                return {
                    rowCount: 1,
                    rows: [{
                            id: `u_${params[1]}`,
                            github_id: params[1],
                            username: params[2],
                            is_new: true,
                            github_installation_id: null,
                            installation_status: 'disconnected'
                        }]
                };
            }
            return { rowCount: 1, rows: [] };
        });
        const [resA, resB] = await Promise.all([
            router.call('GET', '/auth/callback', {
                query: { code: 'code_a', state: 'state_alice' },
                headers: { cookie: `${session_1.OAUTH_STATE_COOKIE_NAME}=state_alice` }
            }),
            router.call('GET', '/auth/callback', {
                query: { code: 'code_b', state: 'state_bob' },
                headers: { cookie: `${session_1.OAUTH_STATE_COOKIE_NAME}=state_bob` }
            })
        ]);
        const cookiesA = resA.getHeader('set-cookie').join('; ');
        const cookiesB = resB.getHeader('set-cookie').join('; ');
        const tokA = (0, session_1.parseCookies)(cookiesA)[session_1.SESSION_COOKIE_NAME];
        const tokB = (0, session_1.parseCookies)(cookiesB)[session_1.SESSION_COOKIE_NAME];
        expect((0, session_1.verifySessionToken)(tokA, { secret: TEST_SECRET })?.githubId).toBe(101);
        expect((0, session_1.verifySessionToken)(tokA, { secret: TEST_SECRET })?.username).toBe('alice');
        expect((0, session_1.verifySessionToken)(tokB, { secret: TEST_SECRET })?.githubId).toBe(202);
        expect((0, session_1.verifySessionToken)(tokB, { secret: TEST_SECRET })?.username).toBe('bob');
        expect(tokA).not.toBe(tokB);
    });
    it('prevents double-tab referral attribution when xmax=0 returns is_new=false and clears ref cookie', async () => {
        const router = createMockRouter();
        (0, auth_1.registerAuthRoutes)(router, logger);
        global.fetch = jest.fn(async (url) => {
            if (url.includes('oauth/access_token'))
                return { ok: true, json: async () => ({ access_token: 'tok_x' }) };
            return { ok: true, json: async () => ({ id: 303, login: 'charlie', email: 'c@example.com' }) };
        });
        mockQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO users')) {
                return { rowCount: 1, rows: [{ id: 'u_303', github_id: 303, username: 'charlie', is_new: false }] };
            }
            return { rowCount: 1, rows: [] };
        });
        const res = await router.call('GET', '/auth/callback', {
            query: { code: 'c1', state: 'st1' },
            headers: { cookie: `${session_1.OAUTH_STATE_COOKIE_NAME}=st1; ${session_1.AFFILIATE_COOKIE_NAME}=friend123` }
        });
        expect(res.redirectUrl).toContain('account_exists_no_referral');
        const referralCalls = mockQuery.mock.calls.filter(c => String(c[0]).includes('INSERT INTO referrals'));
        expect(referralCalls).toHaveLength(0);
        const setCookies = res.getHeader('set-cookie');
        expect(setCookies.some(c => c.startsWith(`${session_1.AFFILIATE_COOKIE_NAME}=;`) && c.includes('Max-Age=0'))).toBe(true);
    });
    it('blocks self-referral attempts for brand-new users', async () => {
        const router = createMockRouter();
        (0, auth_1.registerAuthRoutes)(router, logger);
        global.fetch = jest.fn(async (url) => {
            if (url.includes('oauth/access_token'))
                return { ok: true, json: async () => ({ access_token: 'tok_self' }) };
            return { ok: true, json: async () => ({ id: 404, login: 'sneaky', email: 's@example.com' }) };
        });
        mockQuery.mockImplementation(async (sql) => {
            if (sql.includes('INSERT INTO users')) {
                return { rowCount: 1, rows: [{ id: 'u_404', github_id: 404, username: 'sneaky', is_new: true }] };
            }
            if (sql.includes('SELECT id, github_id, affiliate_code FROM affiliate_users')) {
                // Same github_id as signing-up user -> self-referral!
                return { rowCount: 1, rows: [{ id: 'aff_1', github_id: 404, affiliate_code: 'selfcode' }] };
            }
            return { rowCount: 1, rows: [] };
        });
        await router.call('GET', '/auth/callback', {
            query: { code: 'c2', state: 'st2' },
            headers: { cookie: `${session_1.OAUTH_STATE_COOKIE_NAME}=st2; ${session_1.AFFILIATE_COOKIE_NAME}=selfcode` }
        });
        const referralCalls = mockQuery.mock.calls.filter(c => String(c[0]).includes('INSERT INTO referrals'));
        expect(referralCalls).toHaveLength(0);
    });
    it('rejects forged unsigned session cookies on /auth/user and clears all cookies on /auth/logout', async () => {
        const router = createMockRouter();
        (0, auth_1.registerAuthRoutes)(router, logger);
        const forgedRes = await router.call('GET', '/auth/user', {
            headers: { cookie: `${session_1.SESSION_COOKIE_NAME}=${JSON.stringify({ githubId: 1, username: 'admin' })}` }
        });
        expect(forgedRes.statusCode).toBe(401);
        expect(forgedRes.body.authenticated).toBe(false);
        const logoutRes = await router.call('POST', '/auth/logout');
        expect(logoutRes.statusCode).toBe(200);
        const cleared = logoutRes.getHeader('set-cookie');
        expect(cleared).toHaveLength(3);
        for (const c of cleared) {
            expect(c).toContain('Max-Age=0');
        }
    });
    it('promotes expired plan to queued_plan or downgrades cleanly to free', async () => {
        const router = createMockRouter();
        (0, auth_1.registerAuthRoutes)(router, logger);
        const token = (0, session_1.signSessionToken)({ githubId: 505, username: 'dev' }, { secret: TEST_SECRET });
        // Case 1: queued_plan exists -> promote to pro
        mockQuery
            .mockResolvedValueOnce({
            rowCount: 1,
            rows: [{
                    id: 'u_505',
                    github_id: 505,
                    username: 'dev',
                    plan: 'starter',
                    queued_plan: 'pro',
                    plan_expires_at: '2020-01-01T00:00:00.000Z'
                }]
        })
            .mockResolvedValueOnce({
            rowCount: 1,
            rows: [{
                    id: 'u_505',
                    github_id: 505,
                    username: 'dev',
                    plan: 'pro',
                    queued_plan: null,
                    usage_limit_cap: constants_1.PLAN_LIMITS.pro
                }]
        });
        const promotedRes = await router.call('GET', '/auth/user', {
            headers: { cookie: `${session_1.SESSION_COOKIE_NAME}=${token}` }
        });
        expect(promotedRes.statusCode).toBe(200);
        expect(promotedRes.body.user.plan).toBe('pro');
        expect(promotedRes.body.user.usageLimitCap).toBe(constants_1.PLAN_LIMITS.pro);
        // Case 2: no queued_plan -> downgrade to free
        mockQuery
            .mockResolvedValueOnce({
            rowCount: 1,
            rows: [{
                    id: 'u_505',
                    github_id: 505,
                    username: 'dev',
                    plan: 'pro',
                    queued_plan: null,
                    plan_expires_at: '2020-01-01T00:00:00.000Z'
                }]
        })
            .mockResolvedValueOnce({
            rowCount: 1,
            rows: [{
                    id: 'u_505',
                    github_id: 505,
                    username: 'dev',
                    plan: 'free',
                    usage_limit_cap: constants_1.PLAN_LIMITS.free
                }]
        });
        const downRes = await router.call('GET', '/auth/user', {
            headers: { cookie: `${session_1.SESSION_COOKIE_NAME}=${token}` }
        });
        expect(downRes.statusCode).toBe(200);
        expect(downRes.body.user.plan).toBe('free');
        expect(downRes.body.user.usageLimitCap).toBe(constants_1.PLAN_LIMITS.free);
    });
});
//# sourceMappingURL=auth-flow.test.js.map