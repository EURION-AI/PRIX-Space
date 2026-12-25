"use strict";
/**
 * Deep Security & Logic Tests for GitHub User Routes & Community Routes
 *
 * Covers:
 *   - FREE_MAX_REPOS = 5 enforcement
 *   - Repo name injection / path validation
 *   - Fail-closed GitHub installation ownership check
 *   - Atomic affiliate claim (409 double-claim, 403 insufficient referrals)
 *   - Regression: pro_plus / team users claiming a starter/pro reward NEVER get downgraded!
 *   - Feedback email & message validation
 */
Object.defineProperty(exports, "__esModule", { value: true });
const mockDbQuery = jest.fn();
const mockClientQuery = jest.fn();
const mockClientRelease = jest.fn();
jest.mock('../supabase', () => ({
    db: {
        query: (...args) => mockDbQuery(...args),
        getPool: () => ({
            connect: async () => ({
                query: mockClientQuery,
                release: mockClientRelease
            })
        })
    }
}));
jest.mock('../mount', () => ({
    handleMount: jest.fn(),
    createInstallationOctokit: jest.fn()
}));
const github_routes_1 = require("./github-routes");
const community_1 = require("./community");
const auth_1 = require("./auth");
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
                setHeader: jest.fn(),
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
const TEST_SECRET = 'test-community-gh-signing-secret-32b!!';
const originalEnv = process.env;
const originalFetch = global.fetch;
function authHeaders(githubId = 888, ghToken) {
    const tok = (0, session_1.signSessionToken)({ githubId, username: 'devuser' }, { secret: TEST_SECRET });
    const parts = [`${session_1.SESSION_COOKIE_NAME}=${tok}`];
    if (ghToken) {
        parts.push(`${auth_1.GH_TOKEN_COOKIE_NAME}=${(0, session_1.encryptSecretCookie)(ghToken, { secret: TEST_SECRET })}`);
    }
    return { cookie: parts.join('; ') };
}
beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
        ...originalEnv,
        SESSION_SECRET: TEST_SECRET,
        NODE_ENV: 'test'
    };
});
afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
});
describe('GitHub Routes Security & Logical Guards', () => {
    const logger = { error: jest.fn() };
    it('rejects malformed repo names (XSS / traversal / injection attempts)', async () => {
        const router = createMockRouter();
        (0, github_routes_1.registerGithubRoutes)(router, logger);
        for (const badRepo of ['../etc/passwd', 'owner/repo/extra', 'owner/<script>', 'noslash', '']) {
            const res = await router.call('POST', '/github/select-repo', {
                headers: authHeaders(888),
                body: { repo: badRepo, action: 'add' }
            });
            expect(res.statusCode).toBe(400);
        }
    });
    it('enforces FREE_MAX_REPOS = 5 strictly on free accounts', async () => {
        const router = createMockRouter();
        (0, github_routes_1.registerGithubRoutes)(router, logger);
        mockDbQuery.mockResolvedValueOnce({
            rowCount: 1,
            rows: [{
                    plan: 'free',
                    selected_repos: ['a/1', 'a/2', 'a/3', 'a/4', 'a/5'],
                    github_installation_id: null
                }]
        });
        const res = await router.call('POST', '/github/select-repo', {
            headers: authHeaders(888),
            body: { repo: 'a/6', action: 'add' }
        });
        expect(res.statusCode).toBe(403);
        expect(res.body.error).toContain('5');
    });
    it('fails closed when installationId+repositoryId is set without a GitHub token cookie', async () => {
        const router = createMockRouter();
        (0, github_routes_1.registerGithubRoutes)(router, logger);
        mockDbQuery.mockResolvedValueOnce({
            rowCount: 1,
            rows: [{ plan: 'pro', selected_repos: [], github_installation_id: 42 }]
        });
        const res = await router.call('POST', '/github/select-repo', {
            headers: authHeaders(888), // no ghToken cookie
            body: { repo: 'org/repo', action: 'add', repositoryId: 12345 }
        });
        expect(res.statusCode).toBe(401);
    });
    it('blocks selecting a repo under an installation the user does not own', async () => {
        const router = createMockRouter();
        (0, github_routes_1.registerGithubRoutes)(router, logger);
        mockDbQuery.mockResolvedValueOnce({
            rowCount: 1,
            rows: [{ plan: 'pro', selected_repos: [], github_installation_id: 9999 }]
        });
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ installations: [{ id: 1111 }, { id: 2222 }] })
        }));
        const res = await router.call('POST', '/github/select-repo', {
            headers: authHeaders(888, 'gho_valid_user_tok'),
            body: { repo: 'victim/secret', action: 'add', repositoryId: 12345 }
        });
        expect(res.statusCode).toBe(403);
    });
});
describe('Community & Affiliate Security & Regression Tests', () => {
    const logger = { error: jest.fn() };
    it('blocks double reward claims (409) and insufficient referrals (403)', async () => {
        const router = createMockRouter();
        (0, community_1.registerCommunityRoutes)(router, logger);
        // Already claimed -> 409
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('FROM affiliate_users')) {
                return { rowCount: 1, rows: [{ id: 'a1', reward_claimed: true, paid_referral_count: 10 }] };
            }
            return { rowCount: 1, rows: [] };
        });
        const dupRes = await router.call('POST', '/affiliate/claim', {
            headers: authHeaders(888),
            body: { plan: 'pro' }
        });
        expect(dupRes.statusCode).toBe(409);
        // Not enough paid referrals -> 403
        mockClientQuery.mockImplementation(async (sql) => {
            if (sql.includes('FROM affiliate_users')) {
                return { rowCount: 1, rows: [{ id: 'a1', reward_claimed: false, paid_referral_count: 0 }] };
            }
            return { rowCount: 1, rows: [] };
        });
        const lowRes = await router.call('POST', '/affiliate/claim', {
            headers: authHeaders(888),
            body: { plan: 'pro' }
        });
        expect(lowRes.statusCode).toBe(403);
    });
    it('queues starter/pro reward instead of downgrading pro_plus or team subscribers', async () => {
        const router = createMockRouter();
        (0, community_1.registerCommunityRoutes)(router, logger);
        for (const currentPlan of ['pro_plus', 'team']) {
            mockClientQuery.mockClear();
            mockClientQuery.mockImplementation(async (sql) => {
                if (sql.includes('FROM affiliate_users')) {
                    return { rowCount: 1, rows: [{ id: 'a1', reward_claimed: false, paid_referral_count: 99 }] };
                }
                if (sql.includes('SELECT plan, plan_expires_at FROM users')) {
                    return { rowCount: 1, rows: [{ plan: currentPlan, plan_expires_at: '2027-01-01T00:00:00.000Z' }] };
                }
                return { rowCount: 1, rows: [] };
            });
            const res = await router.call('POST', '/affiliate/claim', {
                headers: authHeaders(888),
                body: { plan: 'pro' }
            });
            expect(res.statusCode).toBe(200);
            const queueUpdate = mockClientQuery.mock.calls.find(c => String(c[0]).includes('SET queued_plan = $1'));
            expect(queueUpdate).toBeDefined();
            const overwriteUpdate = mockClientQuery.mock.calls.find(c => String(c[0]).includes('SET plan = $1'));
            expect(overwriteUpdate).toBeUndefined();
        }
    });
    it('validates feedback message length and email format', async () => {
        const router = createMockRouter();
        (0, community_1.registerCommunityRoutes)(router, logger);
        const shortRes = await router.call('POST', '/feedback', { body: { message: 'hi' } });
        expect(shortRes.statusCode).toBe(400);
        const badEmailRes = await router.call('POST', '/feedback', {
            body: { message: 'Valid feedback message', email: 'not-an-email' }
        });
        expect(badEmailRes.statusCode).toBe(400);
    });
});
//# sourceMappingURL=community-github-security.test.js.map