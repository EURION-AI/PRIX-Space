import {verifyEligibility, admit} from './eligibility'
import {hasAutoFixQuota} from './auto-fix-quota'
import {als} from './context'
import {formatUserResponse} from './routes/auth'
import {periodStart} from './period'
const mockQuery = jest.fn()
jest.mock('./supabase', () => ({
  db: {
    query: (...args: any[]) => mockQuery(...args),
    getPool: () => ({connect: async () => ({query: mockQuery, release: jest.fn()})})
  }
}))

const row = (plan: string, overrides = {}) => ({
  plan,
  installation_status: 'connected',
  github_installation_id: 55,
  selected_repos: ['o/r'],
  last_reset_at: new Date(),
  last_daily_reset: new Date(),
  prs_reviewed_monthly: 0,
  prs_reviewed_daily: 0,
  auto_prs_monthly: 0,
  issues_planned_monthly: 0,
  monthly_grand_total: 0,
  ai_spend_usd: 0,
  ai_reserved_usd: 0,
  ...overrides
})
beforeEach(() => mockQuery.mockReset())
describe('period and account eligibility', () => {
  test.each([
    ['free', 'review', 'prs_reviewed_monthly', 15],
    ['free', 'review', 'prs_reviewed_daily', 5],
    ['free', 'fix', 'auto_prs_monthly', 3],
    ['free', 'plan', 'issues_planned_monthly', 3],
    ['starter', 'review', 'auto_prs_monthly', 400],
    ['starter', 'fix', 'prs_reviewed_monthly', 400],
    ['starter', 'plan', 'issues_planned_monthly', 50],
    ['pro', 'review', 'monthly_grand_total', 1000],
    ['pro_plus', 'fix', 'monthly_grand_total', 1500],
    ['team', 'plan', 'monthly_grand_total', 3000]
  ] as const)('%s %s %s cutoff', async (plan, op, key, limit) => {
    for (const n of [limit - 1, limit, limit + 1]) {
      mockQuery.mockResolvedValueOnce({rows: [row(plan, {[key]: n})]})
      expect((await verifyEligibility(1, 'o/r', false, op)).eligible).toBe(n < limit)
    }
  })
  test.each(['free', 'starter', 'pro', 'pro_plus', 'team'])(
    '%s private repository and hint',
    async plan => {
      mockQuery.mockResolvedValue({rows: [row(plan)]})
      const allowed = !['free', 'starter'].includes(plan)
      expect(await hasAutoFixQuota(1, 'o/r', true)).toBe(allowed)
      expect((await verifyEligibility(1, 'o/r', true, 'plan')).eligible).toBe(allowed)
      expect(await hasAutoFixQuota(1, 'o/unknown', false)).toBe(false)
    }
  )
  test('hint failure is safe', async () => {
    mockQuery.mockRejectedValue(new Error('outage'))
    expect(await hasAutoFixQuota(1, 'o/r', false)).toBe(false)
  })
  test('sixth saved preference is inactive on downgrade', async () => {
    mockQuery.mockResolvedValue({rows: [row('free', {selected_repos: ['a', 'b', 'c', 'd', 'e', 'o/r']})]})
    expect(await hasAutoFixQuota(1, 'o/r', false)).toBe(false)
  })
  test('mixed usage shows monthly reviews only and hides costs', () => {
    const data = formatUserResponse(
      row('free', {prs_reviewed_monthly: 3, prs_reviewed_total: 333, monthly_grand_total: 7})
    )
    expect(data.usagePercent).toBe(20)
    expect(data).not.toHaveProperty('aiBudgetCapUsd')
    expect(data).not.toHaveProperty('aiSpendUsd')
  })
  test('UTC month and leap day anchor', () => {
    const date = new Date('2024-02-29T23:30Z')
    expect(periodStart({plan: 'free'}, date).toISOString()).toBe('2024-02-01T00:00:00.000Z')
    expect(periodStart({plan: 'team', plan_started_at: date}, new Date('2024-03-01'))).toEqual(date)
  })
  test('first request sees fresh monthly counters', async () => {
    mockQuery
      .mockResolvedValueOnce({rows: [row('starter', {last_reset_at: new Date(0), auto_prs_monthly: 400})]})
      .mockResolvedValueOnce({rows: [row('starter')]})
    expect(await hasAutoFixQuota(1, 'o/r', false)).toBe(true)
  })
  test('competing admissions cannot use the same last slot', async () => {
    let count = 14,
      unlock = () => {}
    let prior = Promise.resolve()
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) {
        const wait = prior
        let next!: () => void
        prior = new Promise<void>(resolve => {
          next = resolve
        })
        await wait
        unlock = next
      }
      if (sql.includes('SELECT u.*')) return {rows: [row('free', {prs_reviewed_monthly: count})]}
      if (sql.includes('SET prs_reviewed_monthly = prs_reviewed_monthly')) count++
      if (sql === 'COMMIT' || sql === 'ROLLBACK') unlock()
      return {rows: [], rowCount: 1}
    })
    const ctx: any = {
      payload: {installation: {id: 55}, repository: {owner: {id: 1}, full_name: 'o/r', private: false}}
    }
    const requests = Array.from({length: 8}, () =>
      als.run({probotContext: ctx, octokit: {}, repo: ctx.payload.repository}, () => admit(ctx, 'review'))
    )
    const outcomes = await Promise.allSettled(requests)
    expect(count).toBe(15)
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1)
  })
  test('locked forced review respects denial', async () => {
    const ctx: any = {
      payload: {installation: {id: 55}, repository: {owner: {id: 1}, full_name: 'o/r', private: false}}
    }
    mockQuery.mockResolvedValue({rows: [row('team', {monthly_grand_total: 3000})]})
    await expect(
      als.run({probotContext: ctx, octokit: {}, repo: ctx.payload.repository}, () =>
        admit(ctx, 'review', true)
      )
    ).rejects.toThrow()
    expect(mockQuery).toHaveBeenCalledWith('ROLLBACK')
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('SET prs_reviewed_monthly'))).toBe(false)
  })
})
