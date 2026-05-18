import {isDuplicateIssue, registerIssue, clearDedupCache} from './dedup'

describe('dedup', () => {
  beforeEach(async () => {
    await clearDedupCache()
  })

  describe('isDuplicateIssue', () => {
    it('returns false for new issue', async () => {
      const result = await isDuplicateIssue(
        'src/index.ts',
        'async',
        10,
        15,
        'Missing await on async call'
      )

      expect(result).toBe(false)
    })

    it('returns true after registering', async () => {
      await registerIssue(
        'src/index.ts',
        'async',
        10,
        15,
        'Missing await on async call'
      )

      const result = await isDuplicateIssue(
        'src/index.ts',
        'async',
        10,
        15,
        'Missing await on async call'
      )

      expect(result).toBe(true)
    })

    it('returns true for semantic duplicate with weak phrases removed', async () => {
      await registerIssue(
        'src/utils.ts',
        'async',
        10,
        15,
        'The function might be missing an await call'
      )

      const result = await isDuplicateIssue(
        'src/utils.ts',
        'async',
        10,
        15,
        'Function missing await call'
      )

      expect(result).toBe(true)
    })

    it('does not conflate different types', async () => {
      await registerIssue(
        'src/index.ts',
        'async',
        20,
        25,
        'Missing await on async call'
      )

      const result = await isDuplicateIssue(
        'src/index.ts',
        'bug',
        20,
        25,
        'Missing await on async call'
      )

      expect(result).toBe(false)
    })
  })

  describe('registerIssue', () => {
    it('registers exact and semantic keys', async () => {
      await registerIssue(
        'src/utils.ts',
        'bug',
        1,
        5,
        'Typo in function name'
      )

      const exact = await isDuplicateIssue(
        'src/utils.ts',
        'bug',
        1,
        5,
        'Typo in function name'
      )
      expect(exact).toBe(true)

      const semantic = await isDuplicateIssue(
        'src/utils.ts',
        'bug',
        1,
        5,
        'There is a possible typo in the function name'
      )
      expect(semantic).toBe(true)
    })
  })

  describe('clearDedupCache', () => {
    it('clears all entries', async () => {
      await registerIssue(
        'src/index.ts',
        'async',
        10,
        15,
        'Missing await on async call'
      )
      await clearDedupCache()

      const result = await isDuplicateIssue(
        'src/index.ts',
        'async',
        10,
        15,
        'Missing await on async call'
      )

      expect(result).toBe(false)
    })
  })
})
