import {buildRelatedContext, isTestFile} from './cross-file-context'
import {Prompts} from './prompts'
import {Inputs} from './inputs'

describe('cross-file-context', () => {
  test('detects test files across JS/TS/Python/Go conventions', () => {
    expect(isTestFile('tests/search.test.js')).toBe(true)
    expect(isTestFile('src/__tests__/auth.spec.ts')).toBe(true)
    expect(isTestFile('pkg/service_test.go')).toBe(true)
    expect(isTestFile('tests/test_billing.py')).toBe(true)
    expect(isTestFile('src/services/search.js')).toBe(false)
    expect(isTestFile('src/routes/api.ts')).toBe(false)
  })

  test('extracts imported helper definition for a sibling test file (gng#2 scenario)', () => {
    const testContent = [
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const { filterProductsByPattern } = require('../src/services/search');",
      '',
      "test('filterProductsByPattern matches product name', () => {",
      "  const out = filterProductsByPattern([{ name: 'Starter Widget', sku: 'W-1' }], 'widget');",
      '  assert.equal(out.length, 1);',
      '});'
    ].join('\n')

    const implContent = [
      'function filterProductsByPattern(products, rawPattern) {',
      '  if (!rawPattern) return products;',
      "  const matcher = new RegExp(rawPattern, 'i');",
      '  return products.filter(p => matcher.test(p.name) || matcher.test(p.sku));',
      '}',
      'module.exports = { filterProductsByPattern };'
    ].join('\n')

    const ctx = buildRelatedContext(
      'tests/search.test.js',
      testContent,
      [[5, 8, testContent]],
      [
        {filename: 'tests/search.test.js', content: testContent},
        {filename: 'src/services/search.js', content: implContent}
      ]
    )

    expect(ctx).toContain('### src/services/search.js')
    expect(ctx).toContain('function filterProductsByPattern')
    expect(ctx).toContain("new RegExp(rawPattern, 'i')")
  })

  test('returns empty string when no sibling file matches imports or symbols', () => {
    const ctx = buildRelatedContext(
      'src/util.js',
      'const x = 1;',
      [[1, 1, '+const x = 1;']],
      [{filename: 'src/unrelated.js', content: 'function helper() { return 42; }'}]
    )
    expect(ctx).toBe('')
  })

  test('caps output size cleanly under maxChars', () => {
    const bigImpl =
      'function bigHelper() {\n' + '  const line = "abcdefghij";\n'.repeat(80) + '}\n'
    const ctx = buildRelatedContext(
      'tests/big.test.js',
      "import { bigHelper } from '../src/big';\nbigHelper();",
      [[1, 2, '+bigHelper();']],
      [{filename: 'src/big.js', content: bigImpl}],
      400
    )
    expect(ctx.length).toBeLessThanOrEqual(460)
    expect(ctx).toContain('truncated')
  })

  test('Prompts.renderReviewFileDiff inserts relatedContext verbatim without placeholder collisions', () => {
    const prompts = new Prompts()
    const ins = new Inputs()
    ins.filename = 'tests/search.test.js'
    ins.patches = '+filterProductsByPattern(items, "widget")'
    ins.relatedContext = "### src/services/search.js\n```\nconst matcher = new RegExp(raw, 'i'); // $title $&\n```"

    const rendered = prompts.renderReviewFileDiff(ins)
    expect(rendered).toContain('## Related PR Context')
    expect(rendered).toContain("new RegExp(raw, 'i'); // $title $&")
    expect(rendered).toContain('Do NOT speculate about how an imported or unseen function behaves')
  })
})
