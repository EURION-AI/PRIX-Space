jest.mock('p-limit', () => ({
  __esModule: true,
  default: (concurrency: number) => {
    let active = 0
    const queue: Array<() => void> = []
    const next = () => {
      if (active >= concurrency || queue.length === 0) return
      const run = queue.shift()!
      run()
    }
    return <T>(fn: () => Promise<T> | T): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const execute = () => {
          active++
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
              active--
              next()
            })
        }
        queue.push(execute)
        next()
      })
  }
}))

import {TokenLimits} from './limits'
import {
  getAiLimit,
  getAiLimitHits,
  getGithubLimit,
  getPrLimit,
  incrementAiLimitHit,
  resetConcurrencyLimits
} from './concurrency'
import {
  cleanDescription,
  extractKeyTerms,
  generateMinimalDescription,
  normalizeReviewLanguage,
  stripMarkdown
} from './text-normalizer'
import {
  classifyFile,
  classifyFiles,
  filterFilesForLLM,
  generateConsolidatedRecommendations,
  generateRecommendation,
  getFileCategory,
  logTokenSavings,
  shouldSkipLLM
} from './file-filter'
import {isBotComment, parsePrixCommand} from './command-parser'

describe('limits (TokenLimits)', () => {
  test('selects correct context windows across model families', () => {
    expect(new TokenLimits('moonshotai/kimi-k2').maxTokens).toBe(256000)
    const llama33 = new TokenLimits('llama-3.3-70b-versatile')
    expect(llama33.maxTokens).toBe(12000)
    expect(llama33.responseTokens).toBe(3000)
    expect(llama33.requestTokens).toBe(8500)
    expect(new TokenLimits('qwen-2.5-coder').maxTokens).toBe(128000)
    expect(new TokenLimits('llama-4-scout').maxTokens).toBe(128000)
    expect(new TokenLimits('openai/gpt-oss-120b:free').maxTokens).toBe(128000)
    expect(new TokenLimits('llama-3.2-11b-vision').maxTokens).toBe(128000)
    expect(new TokenLimits('mixtral-8x7b').maxTokens).toBe(128000)
    expect(new TokenLimits('unknown-custom-model').string()).toContain('max_tokens=128000')
  })
})

describe('concurrency queues', () => {
  beforeEach(() => resetConcurrencyLimits())

  test('initializes singleton limiters, tracks hits, and executes bounded work', async () => {
    const pr = getPrLimit(2)
    const ai = getAiLimit(3)
    const gh = getGithubLimit(4)
    expect(getPrLimit(99)).toBe(pr)
    expect(getAiLimit(99)).toBe(ai)
    expect(getGithubLimit(99)).toBe(gh)

    const results = await Promise.all([1, 2, 3].map(n => ai(async () => n * 2)))
    expect(results).toEqual([2, 4, 6])

    expect(getAiLimitHits()).toBe(0)
    incrementAiLimitHit()
    incrementAiLimitHit()
    expect(getAiLimitHits()).toBe(2)

    resetConcurrencyLimits()
    expect(getAiLimitHits()).toBe(0)
  })

  test('isolates AsyncLocalStorage meter context across concurrently queued tasks', async () => {
    const {AsyncLocalStorage} = await import('async_hooks')
    const store = new AsyncLocalStorage<{repo: string; tokens: number}>()
    // Concurrency = 1 forces task B to be dequeued inside task A's continuation.
    const ai = getAiLimit(1)
    const meterA = {repo: 'owner/pr-a', tokens: 0}
    const meterB = {repo: 'owner/pr-b', tokens: 0}
    const seen: Record<string, string | undefined> = {}

    await Promise.all([
      store.run(meterA, () =>
        ai(async () => {
          await new Promise(r => setTimeout(r, 15))
          const current = store.getStore()
          seen.a = current?.repo
          if (current) current.tokens += 100
        })
      ),
      store.run(meterB, () =>
        ai(async () => {
          const current = store.getStore()
          seen.b = current?.repo
          if (current) current.tokens += 25
        })
      )
    ])

    expect(seen).toEqual({a: 'owner/pr-a', b: 'owner/pr-b'})
    expect(meterA.tokens).toBe(100)
    expect(meterB.tokens).toBe(25)
  })
})

describe('text-normalizer', () => {
  test('handles empty strings, weak phrase removal, markdown stripping, and key terms', () => {
    expect(normalizeReviewLanguage('')).toBe('')
    expect(normalizeReviewLanguage("Please note, it's recommended that inconsistent indentation may cause unexpected issues")).toBe('incorrect indentation')

    expect(stripMarkdown('')).toBe('')
    expect(stripMarkdown('Use `const` with **bold** and *italic* and [docs](https://x.test)\n```ts\nconst x=1\n```')).toBe('Use const with bold and italic and docs')

    expect(extractKeyTerms('')).toBe('')
    expect(extractKeyTerms('a to the database query fails under high concurrent traffic loads', 4)).toBe('database query fails under')

    expect(cleanDescription('')).toBe('')
    expect(cleanDescription('**Bug** Confidence: high found here')).toBe('Bug found here')

    expect(generateMinimalDescription('Check null pointer.', 'bug', {functionName: 'Pay'})).toBe('In `Pay`, check null pointer')
  })
})

describe('file-filter', () => {
  test('classifies source, node_modules, lockfiles, and generated artifacts', () => {
    expect(classifyFile('src/index.ts')).toMatchObject({category: 'source', skipLLM: false})
    expect(classifyFile('web/node_modules/pkg/a.js')).toMatchObject({category: 'node_modules', skipLLM: true})
    expect(classifyFile('package-lock.json')).toMatchObject({category: 'lockfile', skipLLM: true})
    expect(classifyFile('pnpm-lock.yaml')).toMatchObject({category: 'lockfile', skipLLM: true})
    expect(classifyFile('dist/app.min.js')).toMatchObject({category: 'generated', skipLLM: true})
    expect(classifyFile('README.md')).toMatchObject({category: 'generated', skipLLM: true})

    expect(shouldSkipLLM('src/app.ts')).toBe(false)
    expect(shouldSkipLLM('yarn.lock')).toBe(true)
    expect(getFileCategory('src/app.ts')).toBe('source')
    expect(filterFilesForLLM(['src/a.ts', 'dist/a.js', 'yarn.lock'])).toEqual(['src/a.ts'])

    const {classifications, metrics} = classifyFiles([
      'src/a.ts', 'node_modules/x/a.js', 'node_modules/y/b.js', 'package-lock.json', 'dist/a.min.js'
    ])
    expect(metrics.skippedFiles).toBe(4)
    expect(metrics.categories).toEqual({node_modules: 2, lockfile: 1, generated: 1})

    expect(generateRecommendation(classifications[0])).toBeNull()
    const recs = generateConsolidatedRecommendations(classifications)
    expect(recs).toHaveLength(3)
    expect(recs[0]).toContain('(2 files)')

    const spy = jest.spyOn(console, 'log').mockImplementation(() => {})
    logTokenSavings(metrics)
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('command-parser edge cases', () => {
  test('parses all Phase 1–6 and backlog commands across !prix, /prix, and prix prefixes', () => {
    const cmds = [
      'plan', 'fix', 'review', 'merge', 'ci', 'test', 'config', 'triage',
      'verify', 'readiness', 'audit', 'remember', 'ask', 'docs', 'impact',
      'contracts', 'heal', 'implement', 'completeness', 'refactor', 'optimize',
      'split', 'rebase', 'migrate', 'issue', 'release', 'explain', 'benchmark',
      'coverage', 'reproduce', 'clean', 'onboarding', 'checklist', 'help'
    ]
    for (const c of cmds) {
      expect(parsePrixCommand(`!prix ${c} --flag val`)).toEqual({
        isPrixCommand: true,
        command: c,
        args: ['--flag', 'val'],
        rawCommand: `!prix ${c} --flag val`
      })
      expect(parsePrixCommand(`/prix ${c.toUpperCase()}`).command).toBe(c)
      expect(parsePrixCommand(`  prix   ${c}  `).command).toBe(c)
    }
  })

  test('blocks prototype keys and ignores non-commands', () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'unknowncmd']) {
      expect(parsePrixCommand(`!prix ${key}`)).toMatchObject({isPrixCommand: true, command: null})
    }
    expect(parsePrixCommand('hello world')).toEqual({isPrixCommand: false, command: null, args: [], rawCommand: ''})
    expect(parsePrixCommand('')).toEqual({isPrixCommand: false, command: null, args: [], rawCommand: ''})
  })

  test('isBotComment detects bots case-insensitively and handles undefined', () => {
    expect(isBotComment(undefined)).toBe(false)
    expect(isBotComment('')).toBe(false)
    expect(isBotComment('PRIX-AI[BOT]')).toBe(true)
    expect(isBotComment('dependabot[bot]')).toBe(true)
    expect(isBotComment('alice')).toBe(false)
  })
})
