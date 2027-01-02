jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

import {extractFileMetadata} from '../intelligence/indexer'
import {buildBacklogReport} from './commands'

describe('Roadmap §5 Backlog Commands', () => {
  const entries = [
    extractFileMetadata('src/routes/orders.ts', '1', `router.get('/orders', fn)\nSELECT * FROM orders;\nSELECT * FROM items;\nSELECT * FROM users;`),
    extractFileMetadata('src/components/Orders.tsx', '2', `export function Orders() { if (a && b && c) return null }`),
    extractFileMetadata('supabase/migrations/001.sql', '3', `CREATE TABLE orders (id int);`),
    extractFileMetadata('src/routes/orders.test.ts', '4', `test('orders', () => {})`)
  ]

  test('all 14 backlog commands produce structured reports with explicit guardrails', () => {
    const cmds = [
      'refactor', 'optimize', 'split', 'rebase', 'migrate', 'issue', 'release',
      'explain', 'benchmark', 'coverage', 'reproduce', 'clean', 'onboarding', 'checklist'
    ]
    for (const cmd of cmds) {
      const report = buildBacklogReport(cmd, ['orders'], 'owner/repo', '1234567890', entries)
      expect(report.command).toBe(cmd)
      expect(report.guardrails.length).toBeGreaterThanOrEqual(1)
      expect(report.title).toContain('12345678')
    }
  })

  test('coverage and benchmark explicitly remain incomplete without measured evidence', () => {
    expect(buildBacklogReport('coverage', [], 'owner/repo', '1234567890', entries).status).toBe('incomplete')
    expect(buildBacklogReport('benchmark', [], 'owner/repo', '1234567890', entries).status).toBe('incomplete')
  })

  test('issue and release require explicit approval', () => {
    expect(buildBacklogReport('issue', [], 'owner/repo', '1234567890', entries).status).toBe('approval_required')
    expect(buildBacklogReport('release', [], 'owner/repo', '1234567890', entries).status).toBe('approval_required')
  })

  test('explain skips YAML configs and defaults to highest-complexity code file', () => {
    const withYaml = [
      extractFileMetadata('.github/workflows/prix-verify.yml', '0', 'name: verify\non: push'),
      ...entries
    ]
    const report = buildBacklogReport('explain', [], 'owner/repo', '1234567890', withYaml)
    expect(report.summary).toContain('src/components/Orders.tsx')
    expect(report.summary).not.toContain('.github/workflows')
  })

  test('coverage lists exact untested source files and clean surfaces unimported modules', () => {
    const withUntested = [
      ...entries,
      extractFileMetadata('src/services/discounts.ts', '5', 'export function applyDiscount(x) { return x * 0.9 }')
    ]
    const cov = buildBacklogReport('coverage', [], 'owner/repo', '1234567890', withUntested)
    expect(cov.items.some(i => i.includes('src/services/discounts.ts'))).toBe(true)
    const clean = buildBacklogReport('clean', [], 'owner/repo', '1234567890', withUntested)
    expect(clean.items.some(i => i.includes('discounts.ts'))).toBe(true)
  })

  test('split includes changed Go, Rust, Python, and TS files beyond route/service names', () => {
    const multiLang = [
      ...entries,
      extractFileMetadata('go_r3/doc_reader.go', '6', 'package doc\nfunc Read() {}'),
      extractFileMetadata('rs_r3/frame_decoder.rs', '7', 'pub fn decode() {}'),
      extractFileMetadata('py_r3/loader.py', '8', 'def load(): pass'),
      extractFileMetadata('src/disbursementQueue.ts', '9', 'export function dispatch() {}')
    ]
    const split = buildBacklogReport(
      'split',
      [],
      'owner/repo',
      '1234567890',
      multiLang,
      ['go_r3/doc_reader.go', 'rs_r3/frame_decoder.rs', 'py_r3/loader.py', 'src/disbursementQueue.ts']
    )
    const joined = split.items.join('\n')
    expect(joined).toContain('go_r3/doc_reader.go')
    expect(joined).toContain('rs_r3/frame_decoder.rs')
    expect(joined).toContain('py_r3/loader.py')
    expect(joined).toContain('src/disbursementQueue.ts')
    // Must exclude unchanged migrations/tests when PR diff file list is provided
    expect(joined).not.toContain('supabase/migrations/001.sql')
    expect(joined).not.toContain('src/routes/orders.test.ts')
    expect(split.summary).toContain('across 4 changed file(s)')
  })

  test('onboarding omits .env.example instruction when repo has no env template file', () => {
    const withoutEnv = buildBacklogReport('onboarding', [], 'owner/repo', '1234567890', entries)
    expect(withoutEnv.items.join('\n')).not.toContain('.env.example')

    const withEnv = buildBacklogReport('onboarding', [], 'owner/repo', '1234567890', [
      ...entries,
      extractFileMetadata('.env.example', '9', 'FOO=bar')
    ])
    expect(withEnv.items.join('\n')).toContain('.env.example')
  })
})
