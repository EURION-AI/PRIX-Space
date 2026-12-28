import {als} from './context'
import {dispatch} from './dispatch'
const mockSql = jest.fn()
jest.mock('./supabase', () => ({
  db: {
    query: (...args: any[]) => mockSql(...args),
    getPool: () => ({connect: async () => ({query: mockSql, release: jest.fn()})})
  }
}))

describe('model admission and settlement', () => {
  const run = (spend: number, send: jest.Mock, tools = false, plan = 'pro') => {
    mockSql.mockImplementation(async (sql: string) => ({
      rowCount: 1,
      rows: sql.includes('INSERT')
        ? [{id: 'r'}]
        : sql.includes('SELECT')
          ? [
              {
                period: '2026-02-01T00:00:00Z',
                plan,
                github_installation_id: 42,
                installation_status: 'connected',
                selected_repos: ['o/r'],
                ai_spend_usd: spend,
                ai_budget_cap_usd: 1,
                ai_reserved_usd: 0
              }
            ]
          : []
    }))
    return als.run(
      {
        repo: {owner: 'o', repo: 'r'},
        probotContext: {},
        octokit: {},
        meter: {
          id: 5,
          installationId: 42,
          repoName: 'o/r',
          period: Date.parse('2026-02-01T00:00:00Z'),
          plan,
          cost: 0,
          tokens: 0,
          model: ''
        }
      },
      () =>
        dispatch(
          {
            model: 'primary',
            models: ['primary', 'fallback'],
            messages: [],
            ...(tools ? {tools: [{}]} : {})
          },
          send
        )
    )
  }
  beforeEach(() => {
    mockSql.mockReset()
  })
  test.each([
    [0.74, 'primary'],
    [0.75, 'primary'],
    [0.76, 'primary'],
    [1, 'openrouter/free']
  ] as const)('spent %s routes to %s', async (spend, model) => {
    const prevLite = process.env.OPENROUTER_LITE_MODEL
    const prevFree = process.env.OPENROUTER_FREE_MODELS
    delete process.env.OPENROUTER_LITE_MODEL
    delete process.env.OPENROUTER_FREE_MODELS
    try {
      const send = jest.fn().mockResolvedValue({usage: {cost: spend === 1 ? 0 : 0.001, total_tokens: 57}})
      await run(spend, send)
      const req = send.mock.calls[0][0]
      expect(req.model).toBe(model)
      if (spend >= 0.75) expect(req.models).toBeUndefined()
      expect(
        mockSql.mock.calls.find(([s]) => s.includes('ai_reserved_usd=ai_reserved_usd-'))?.[1].slice(0, 4)
      ).toEqual([5, expect.any(Number), spend === 1 ? 0 : 0.001, 57])
    } finally {
      if (prevLite !== undefined) process.env.OPENROUTER_LITE_MODEL = prevLite
      if (prevFree !== undefined) process.env.OPENROUTER_FREE_MODELS = prevFree
    }
  })
  test('free is always zero-price, drops require_parameters, and supports OPENROUTER_FREE_MODELS override', async () => {
    const prev = process.env.OPENROUTER_FREE_MODELS
    try {
      delete process.env.OPENROUTER_FREE_MODELS
      const send = jest.fn().mockResolvedValue({})
      await run(0, send, false, 'free')
      expect(send.mock.calls[0][0].provider.max_price).toEqual({
        prompt: 0,
        completion: 0,
        request: 0,
        image: 0
      })
      expect(send.mock.calls[0][0].model).toBe('openrouter/free')
      expect(send.mock.calls[0][0].models).toBeUndefined()
      expect(send.mock.calls[0][0].provider.require_parameters).toBeUndefined()

      process.env.OPENROUTER_FREE_MODELS = 'qwen/free-a, google/free-b'
      send.mockClear()
      await run(0, send, false, 'free')
      expect(send.mock.calls[0][0].model).toBe('qwen/free-a')
      expect(send.mock.calls[0][0].models).toEqual(['google/free-b', 'openrouter/free'])
      expect(send.mock.calls[0][0].provider.max_price).toEqual({
        prompt: 0,
        completion: 0,
        request: 0,
        image: 0
      })
    } finally {
      if (prev === undefined) delete process.env.OPENROUTER_FREE_MODELS
      else process.env.OPENROUTER_FREE_MODELS = prev
    }
  })
  test.each([0.75, 1])('tools denied at %s', async n => {
    const send = jest.fn()
    await expect(run(n, send, true)).rejects.toThrow('Tools unavailable')
    expect(send).not.toHaveBeenCalled()
  })
  test('failed call releases its own reservation', async () => {
    await expect(run(0, jest.fn().mockRejectedValue(new Error('outage')))).rejects.toThrow('outage')
    const hold = mockSql.mock.calls.find(([s]) => s.includes('ai_reserved_usd=ai_reserved_usd+'))?.[1][1]
    expect(hold).toBeGreaterThan(0)
    expect(
      mockSql.mock.calls.find(([s]) => s.includes('ai_reserved_usd=ai_reserved_usd-'))?.[1].slice(0, 4)
    ).toEqual([5, hold, 0, 0])
  })
})
