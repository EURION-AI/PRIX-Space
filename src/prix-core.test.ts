jest.mock('p-limit', () => ({
  __esModule: true,
  default: (concurrency: number) => {
    let active = 0
    const queue: Array<() => void> = []
    const next = () => {
      if (active >= concurrency || queue.length === 0) return
      active++
      const run = queue.shift()!
      run()
    }
    return <T>(fn: () => Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        queue.push(() => {
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
              active--
              next()
            })
        })
        next()
      })
  }
}))

jest.mock('p-retry', () => ({
  __esModule: true,
  default: (fn: () => Promise<any>) => fn(),
  AbortError: class AbortError extends Error {
    constructor(msg: string) {
      super(msg)
      this.name = 'AbortError'
    }
  }
}))

import {buildFallbackChain} from './bot'
import {Options} from './options'
import {getPrLimit, getAiLimit, resetConcurrencyLimits} from './concurrency'
import {createDedupCache} from './dedup'

describe('OpenRouter config, concurrency deadlock safety & scoped dedup', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {...originalEnv}
    resetConcurrencyLimits()
  })

  afterAll(() => {
    process.env = originalEnv
  })

  test('reads plug-and-play OpenRouter models from env vars', () => {
    process.env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash'
    process.env.OPENROUTER_LIGHT_MODEL = 'google/gemini-2.5-flash'
    process.env.OPENROUTER_FALLBACK_MODELS =
      'qwen/qwen3-235b-a22b-2507, openai/gpt-oss-120b, deepseek/deepseek-v4.1-flash'

    expect(Options.getEnvModel()).toBe('deepseek/deepseek-v4.1-flash')
    expect(Options.getEnvLightModel()).toBe('google/gemini-2.5-flash')
    expect(buildFallbackChain(Options.getEnvModel())).toEqual([
      'qwen/qwen3-235b-a22b-2507',
      'openai/gpt-oss-120b'
    ])
  })

  test('outer PR limiter and inner AI limiter do NOT deadlock at max saturation', async () => {
    const prLimit = getPrLimit(2)
    const aiLimit = getAiLimit(2)

    const tasks = [1, 2, 3, 4].map(id =>
      prLimit(async () => {
        return aiLimit(async () => {
          await new Promise(r => setTimeout(r, 15))
          return id * 10
        })
      })
    )

    const results = await Promise.all(tasks)
    expect(results).toEqual([10, 20, 30, 40])
  })

  test('scoped dedup caches isolate concurrent PRs and respect file paths', async () => {
    const prA = createDedupCache()
    const prB = createDedupCache()

    await prA.registerIssue('src/a.ts', 'security', 10, 12, 'Missing auth check')
    // Same issue pattern in DIFFERENT file must NOT be suppressed
    expect(
      await prA.isDuplicateIssue('src/b.ts', 'security', 10, 12, 'Missing auth check')
    ).toBe(false)
    // Same issue in SAME file IS suppressed
    expect(
      await prA.isDuplicateIssue('src/a.ts', 'security', 10, 12, 'Missing auth check')
    ).toBe(true)

    // Clearing PR B must NOT wipe PR A
    await prB.clear()
    expect(
      await prA.isDuplicateIssue('src/a.ts', 'security', 10, 12, 'Missing auth check')
    ).toBe(true)
  })
})
