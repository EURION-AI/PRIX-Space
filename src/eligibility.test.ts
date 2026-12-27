import {
  canAccessSelectedRepo,
  incrementConsumption,
  logAuditCompletion,
  resetUserConsumption,
  verifyEligibility
} from './eligibility'
import {db} from './supabase'

jest.mock('./supabase', () => ({
  db: {
    query: jest.fn(),
    getPool: jest.fn()
  }
}))

describe('AI spend & audit log persistence (eligibility.ts)', () => {
  const mockQuery = jest.fn()
  const mockRelease = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    mockQuery.mockResolvedValue({rows: []})
    ;(db.query as jest.Mock).mockResolvedValue({rows: []})
    ;(db.getPool as jest.Mock).mockReturnValue({
      connect: jest.fn().mockResolvedValue({
        query: mockQuery,
        release: mockRelease
      })
    })
  })

  it.each([
    ['free', false, 1, true],
    ['free', false, 6, false],
    ['free', true, 1, false],
    ['starter', true, 1, false],
    ['pro', true, 6, true],
    ['pro_plus', true, 1, true],
    ['team', true, 1, true],
    ['unknown', false, 1, false]
  ] as const)('CI access on %s private=%s selection=%s', async (plan, isPrivate, position, expected) => {
    const repo = {owner: {id: 1, type: 'User'}, full_name: 'a/b', private: isPrivate}
    const account = {
      plan, last_reset_at: new Date(), last_daily_reset: new Date(),
      selected_repos: [...Array(position - 1).fill('other'), repo.full_name],
      github_installation_id: 3, installation_status: 'connected',
      prs_reviewed_daily: 500, monthly_grand_total: 9999
    }
    mockQuery.mockResolvedValue({rows: [account]})
    await expect(canAccessSelectedRepo(repo, 3)).resolves.toBe(expected)
    await expect(canAccessSelectedRepo(repo, 4)).resolves.toBe(false)
    await expect(canAccessSelectedRepo({...repo, full_name: 'removed'}, 3)).resolves.toBe(false)
    account.installation_status = 'suspended'
    await expect(canAccessSelectedRepo(repo, 3)).resolves.toBe(false)
    expect(mockQuery.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
  })

  it('persists ai_spend_usd and ai_tokens_monthly in incrementConsumption', async () => {
    await incrementConsumption(12345, 'review', undefined, {
      costUsd: 0.0123,
      tokensUsed: 4500.6
    })

    expect(db.query).toHaveBeenCalledTimes(1)
    const [sql, params] = (db.query as jest.Mock).mock.calls[0]
    expect(sql).toContain('ai_spend_usd = COALESCE(ai_spend_usd, 0) + $2')
    expect(sql).toContain(
      'ai_tokens_monthly = COALESCE(ai_tokens_monthly, 0) + $3'
    )
    expect(params).toEqual([12345, 0.0123, 4501])
  })

  it.each([
    ['pro', 1000, 'Pro', '1,000'],
    ['pro_plus', 1500, 'Pro+', '1,500'],
    ['team', 3000, 'Team', '3,000']
  ])('explains the monthly cap for %s', async (plan, cap, label, displayCap) => {
    const query = jest.fn().mockResolvedValue({
      rows: [{
        plan,
        selected_repos: ['a/b'],
        last_reset_at: new Date(),
        last_daily_reset: new Date(),
        monthly_grand_total: cap
      }]
    })
    const result = await verifyEligibility(1, 'a/b', false, 'review', {query})
    expect(result.eligible).toBe(false)
    expect(result.reason).toContain(`${label} Monthly Limit Reached`)
    expect(result.reason).toContain(`${displayCap} operations`)
    expect(result.reason).not.toMatch(/abuse|spam/i)
  })

  it('commits transaction with extended audit_logs columns in logAuditCompletion', async () => {
    await logAuditCompletion(777, 'org/repo', 42, {
      operationType: 'review',
      modelUsed: 'deepseek/deepseek-v4.1-flash-1214',
      tokensUsed: 12000,
      costUsd: 0.0042,
      durationMs: 1850
    })

    const calls = mockQuery.mock.calls
    expect(calls[0][0]).toBe('BEGIN')
    expect(calls[1][0]).toContain('UPDATE user_consumption')
    expect(calls[1][1]).toEqual([777, 0.0042, 12000])
    expect(calls[2][0]).toContain('INSERT INTO audit_logs')
    expect(calls[2][1]).toEqual([
      777,
      'org/repo',
      42,
      'review',
      'deepseek/deepseek-v4.1-flash-1214',
      12000,
      0.0042,
      1850
    ])
    expect(calls[3][0]).toBe('COMMIT')
    expect(mockRelease).toHaveBeenCalledTimes(1)
  })

  it('clamps negative/missing metrics cleanly to zero / null', async () => {
    await logAuditCompletion(888, 'org/repo2', 9, {
      costUsd: -5,
      tokensUsed: -100,
      durationMs: -12
    })

    const calls = mockQuery.mock.calls
    expect(calls[1][1]).toEqual([888, 0, 0])
    expect(calls[2][1]).toEqual([888, 'org/repo2', 9, 'review', null, 0, 0, 0])
  })

  it('rolls back and releases client if INSERT fails', async () => {
    mockQuery
      .mockResolvedValueOnce({rows: []}) // BEGIN
      .mockResolvedValueOnce({rows: []}) // UPDATE
      .mockRejectedValueOnce(new Error('insert failed')) // INSERT

    await expect(
      logAuditCompletion(999, 'org/repo3', 1, {costUsd: 0.01})
    ).rejects.toThrow('insert failed')

    expect(mockQuery).toHaveBeenCalledWith('ROLLBACK')
    expect(mockRelease).toHaveBeenCalledTimes(1)
  })

  it('resets ai_spend_usd and ai_tokens_monthly in resetUserConsumption', async () => {
    await resetUserConsumption(12345)

    const [sql, params] = (db.query as jest.Mock).mock.calls[0]
    expect(sql).toContain('ai_spend_usd = 0, ai_tokens_monthly = 0')
    expect(params).toEqual([12345])
  })
})
