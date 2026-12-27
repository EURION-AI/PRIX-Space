import {parse as parseYaml} from 'yaml'
import {
  dispatchVerificationWorkflow,
  getCallbackUrl,
  hasVerificationWorkflow,
  isActionsCallbackConfigured,
  mintJobToken,
  renderActionsWorkflow,
  verifyJobToken,
  WORKFLOW_FILE,
  WORKFLOW_PATH
} from './actions'

const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'

describe('verification/actions', () => {
  const origSecret = process.env.PRIX_VERIFY_CALLBACK_SECRET
  const origSession = process.env.SESSION_SECRET
  const origApi = process.env.PRIX_API_SECRET
  const origUrl = process.env.PRIX_VERIFY_CALLBACK_URL
  const origAppUrl = process.env.APP_URL

  beforeEach(() => {
    process.env.PRIX_VERIFY_CALLBACK_SECRET = 's'.repeat(40)
    delete process.env.PRIX_VERIFY_CALLBACK_URL
    process.env.APP_URL = 'https://api.example.test/'
  })

  afterAll(() => {
    process.env.PRIX_VERIFY_CALLBACK_SECRET = origSecret
    process.env.SESSION_SECRET = origSession
    process.env.PRIX_API_SECRET = origApi
    process.env.PRIX_VERIFY_CALLBACK_URL = origUrl
    process.env.APP_URL = origAppUrl
  })

  test('isActionsCallbackConfigured and getCallbackUrl respect env configuration', () => {
    expect(isActionsCallbackConfigured()).toBe(true)
    expect(getCallbackUrl()).toBe(
      'https://api.example.test/api/verification/callback'
    )

    process.env.PRIX_VERIFY_CALLBACK_URL = 'https://override.test/cb'
    expect(getCallbackUrl()).toBe('https://override.test/cb')

    process.env.PRIX_VERIFY_CALLBACK_SECRET = 'short'
    delete process.env.SESSION_SECRET
    delete process.env.PRIX_API_SECRET
    expect(isActionsCallbackConfigured()).toBe(false)
    expect(() =>
      mintJobToken({
        jobId: UUID_1,
        lease: UUID_2,
        repositoryId: 99,
        deadline: new Date(Date.now() + 300_000)
      })
    ).toThrow(/not configured/)
  })

  test('mintJobToken and verifyJobToken roundtrip and reject tampering or wrong secret', () => {
    const token = mintJobToken({
      jobId: UUID_1,
      lease: UUID_2,
      repositoryId: 101,
      deadline: new Date(Date.now() + 300_000)
    })
    const claims = verifyJobToken(token)
    expect(claims).toMatchObject({
      jobId: UUID_1,
      lease: UUID_2,
      repositoryId: 101
    })
    expect(claims!.exp).toBeGreaterThan(Date.now())

    // Tampered payload
    const [payload, sig] = token.split('.')
    const forged = Buffer.from(
      JSON.stringify({
        jobId: UUID_1,
        lease: UUID_2,
        repositoryId: 999,
        exp: Date.now() + 60_000
      })
    ).toString('base64url')
    expect(verifyJobToken(`${forged}.${sig}`)).toBeNull()

    // Tampered signature
    expect(verifyJobToken(`${payload}.bad-signature`)).toBeNull()
    expect(verifyJobToken('not-a-token')).toBeNull()
    expect(verifyJobToken(undefined)).toBeNull()

    // Different secret
    process.env.PRIX_VERIFY_CALLBACK_SECRET = 'x'.repeat(40)
    expect(verifyJobToken(token)).toBeNull()
  })

  test('hasVerificationWorkflow handles present file and 404 cleanly', async () => {
    const api = {
      repos: {
        getContent: jest
          .fn()
          .mockResolvedValueOnce({data: {type: 'file', path: WORKFLOW_PATH}})
          .mockRejectedValueOnce(Object.assign(new Error('nope'), {status: 404}))
          .mockRejectedValueOnce(new Error('boom'))
      }
    }
    expect(await hasVerificationWorkflow(api, {owner: 'a', repo: 'b'}, 'main')).toBe(
      true
    )
    expect(await hasVerificationWorkflow(api, {owner: 'a', repo: 'b'}, 'main')).toBe(
      false
    )
    await expect(
      hasVerificationWorkflow(api, {owner: 'a', repo: 'b'}, 'main')
    ).rejects.toThrow('boom')
  })

  test('dispatchVerificationWorkflow invokes workflow_dispatch with minimal scoped inputs', async () => {
    const createWorkflowDispatch = jest.fn().mockResolvedValue({})
    await dispatchVerificationWorkflow(
      {actions: {createWorkflowDispatch}},
      {owner: 'alice', repo: 'app'},
      'main',
      {jobId: UUID_1, token: 'tok'}
    )
    expect(createWorkflowDispatch).toHaveBeenCalledWith({
      owner: 'alice',
      repo: 'app',
      workflow_id: WORKFLOW_FILE,
      ref: 'main',
      inputs: {
        job_id: UUID_1,
        token: 'tok',
        callback_url: 'https://api.example.test/api/verification/callback'
      }
    })
  })

  test('renderActionsWorkflow emits valid YAML with syntactically valid Node runner', () => {
    const yaml = renderActionsWorkflow()
    const parsed: any = parseYaml(yaml)
    expect(parsed.name).toBe('PRIX Verify')
    expect(parsed.permissions).toEqual({contents: 'read'})
    expect(Object.keys(parsed.on.workflow_dispatch.inputs)).toEqual([
      'job_id',
      'token',
      'callback_url'
    ])
    const runStep = parsed.jobs.verify.steps.find((s: any) =>
      String(s.name).includes('Run PRIX')
    )
    expect(runStep).toBeDefined()
    const match = /node <<'EOF'\n([\s\S]+)\nEOF\s*$/.exec(runStep.run)
    expect(match).not.toBeNull()
    // Ensure embedded JS parses cleanly
    expect(() => new Function(match![1])).not.toThrow()
    // Ensure no global worker secret leaked into workflow template
    expect(yaml).not.toContain('PRIX_WORKER_TOKEN')
  })
})
