import {AUTO_FIX_LIMITS, getAutoFixQuota} from './auto-fix-quota'

jest.mock('./supabase', () => ({
  db: {
    query: jest.fn(),
  },
}))

const {db} = jest.requireMock('./supabase')

const getCurrentMonth = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

describe('auto-fix-quota', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('AUTO_FIX_LIMITS', () => {
    it('has correct tier limits', () => {
      expect(AUTO_FIX_LIMITS.free).toBe(5)
      expect(AUTO_FIX_LIMITS.base).toBe(75)
      expect(AUTO_FIX_LIMITS.pro).toBe(200)
    })
  })

  describe('getAutoFixQuota', () => {
    it('returns full quota when no usage exists', async () => {
      ;(db.query as jest.Mock).mockResolvedValue({rows: []})

      const quota = await getAutoFixQuota('owner/repo')

      expect(quota.limit).toBe(75)
      expect(quota.used).toBe(0)
      expect(quota.remaining).toBe(75)
    })

    it('calculates remaining from DB usage', async () => {
      ;(db.query as jest.Mock).mockResolvedValue({rows: [{used: 10}]})

      const quota = await getAutoFixQuota('owner/repo')

      expect(quota.limit).toBe(75)
      expect(quota.used).toBe(10)
      expect(quota.remaining).toBe(65)
    })

    it('caps remaining at 0', async () => {
      ;(db.query as jest.Mock).mockResolvedValue({rows: [{used: 200}]})

      const quota = await getAutoFixQuota('owner/repo')

      expect(quota.remaining).toBe(0)
    })

    it('respects plan tier', async () => {
      ;(db.query as jest.Mock).mockResolvedValue({rows: []})

      const freeQuota = await getAutoFixQuota('owner/repo', 'free')
      expect(freeQuota.limit).toBe(5)

      const proQuota = await getAutoFixQuota('owner/repo', 'pro')
      expect(proQuota.limit).toBe(200)
    })
  })
})