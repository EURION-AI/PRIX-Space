const mockDbQuery = jest.fn()
const mockGetCommit = jest.fn()
const mockGetRepo = jest.fn()
const mockCanAccess = jest.fn()

jest.mock('../supabase', () => ({
  db: {query: (...args: any[]) => mockDbQuery(...args)}
}))

jest.mock('../eligibility', () => ({
  canAccessSelectedRepo: (...args: any[]) => mockCanAccess(...args)
}))

jest.mock('../mount', () => ({
  createAppOctokit: async () => ({
    request: async () => ({data: {account: {id: 888}, suspended_at: null}})
  }),
  createInstallationOctokit: async () => ({
    octokit: {
      repos: {
        get: (...args: any[]) => mockGetRepo(...args),
        getCommit: (...args: any[]) => mockGetCommit(...args)
      }
    }
  })
}))

import {registerGithubRoutes} from './github-routes'
import {GH_TOKEN_COOKIE_NAME} from './auth'
import {SESSION_COOKIE_NAME, encryptSecretCookie, signSessionToken} from '../auth/session'

function createMockRouter() {
  const routes = new Map<string, (req: any, res: any) => any>()
  return {
    get: (p: string, h: any) => routes.set(`GET ${p}`, h),
    post: (p: string, h: any) => routes.set(`POST ${p}`, h),
    call: async (method: string, path: string, reqOverrides: any = {}) => {
      const handler = routes.get(`${method} ${path}`)
      if (!handler) throw new Error(`Missing route ${method} ${path}`)
      const res: any = {
        statusCode: 200,
        body: undefined,
        status(c: number) {
          this.statusCode = c
          return this
        },
        json(b: any) {
          this.body = b
          return this
        }
      }
      await handler({headers: {}, body: {}, ...reqOverrides}, res)
      return res
    }
  }
}

const TEST_SECRET = 'test-gh-config-empty-signing-secret-32b!'
const originalEnv = process.env

beforeEach(() => {
  jest.clearAllMocks()
  process.env = {
    ...originalEnv,
    SESSION_SECRET: TEST_SECRET,
    APP_ID: '123',
    PRIVATE_KEY: 'test-key',
    NODE_ENV: 'test'
  }
  mockDbQuery.mockResolvedValue({rows: [{github_installation_id: 99}]})
  mockGetRepo.mockResolvedValue({
    data: {
      id: 42,
      full_name: 'dev/empty-repo',
      owner: {id: 888, type: 'User'},
      private: false,
      default_branch: 'main'
    }
  })
  mockCanAccess.mockResolvedValue(true)
  mockGetCommit.mockRejectedValue(
    Object.assign(new Error('Git Repository is empty.'), {status: 409})
  )
})

afterAll(() => {
  process.env = originalEnv
})

function authHeaders() {
  const session = signSessionToken({githubId: 888, username: 'dev'}, {secret: TEST_SECRET})
  const gh = encryptSecretCookie('gho_test', {secret: TEST_SECRET})
  return {cookie: `${SESSION_COOKIE_NAME}=${session}; ${GH_TOKEN_COOKIE_NAME}=${gh}`}
}

describe('POST /github/config on empty repositories', () => {
  const logger = {error: jest.fn()}

  it('returns default template and clear warning on read', async () => {
    const router = createMockRouter()
    registerGithubRoutes(router, logger)

    const res = await router.call('POST', '/github/config', {
      headers: authHeaders(),
      body: {action: 'read', repo: 'dev/empty-repo', repositoryId: 42}
    })
    expect(res.statusCode).toBe(200)
    expect(res.body.empty).toBe(true)
    expect(res.body.exists).toBe(false)
    expect(res.body.baseSha).toBe('')
    expect(res.body.warning).toMatch(/no commits yet/i)
    expect(res.body.config).toBeDefined()
    expect(typeof res.body.text).toBe('string')
  })

  it('allows YAML validation and blocks draft PR creation with 409', async () => {
    const router = createMockRouter()
    registerGithubRoutes(router, logger)

    const valRes = await router.call('POST', '/github/config', {
      headers: authHeaders(),
      body: {action: 'validate', repo: 'dev/empty-repo', repositoryId: 42, text: 'review:\n  auto_review: false'}
    })
    expect(valRes.statusCode).toBe(200)
    expect(valRes.body.empty).toBe(true)
    expect(valRes.body.config.review.auto_review).toBe(false)

    const propRes = await router.call('POST', '/github/config', {
      headers: authHeaders(),
      body: {action: 'propose', repo: 'dev/empty-repo', repositoryId: 42, text: 'review:\n  auto_review: false', baseSha: ''}
    })
    expect(propRes.statusCode).toBe(409)
    expect(propRes.body.error).toMatch(/no commits yet/i)
  })
})
