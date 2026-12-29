import {
  parseSearchReplaceBlocks,
  hasSearchReplaceBlocks,
  applySearchReplaceBlocks
} from './search-replace'
import {
  detectLanguageFromFilename,
  extractIssueContextAPI
} from './api-context-extractor'
import {buildAutofixPrompt} from './prompt-builder'
import {
  applyPatchAPI,
  findNewDuplicateSymbols,
  validatePatchedSyntax
} from './api-patch-applicator'
import {processGroupedIssues} from './index'
import {detectIssueMode, heuristicFileSelection} from '../planner/selection'

describe('SEARCH/REPLACE patch engine', () => {
  test('parses single and multiple blocks and strips <think> tags', () => {
    const llmOutput = [
      '<think>reasoning here</think>',
      '<<<<<<< SEARCH',
      'const x = 1',
      '=======',
      'const x = 2',
      '>>>>>>> REPLACE',
      '',
      '<<<<<<< SEARCH',
      'return x',
      '=======',
      'return x * 2',
      '>>>>>>> REPLACE'
    ].join('\n')

    expect(hasSearchReplaceBlocks(llmOutput)).toBe(true)
    const blocks = parseSearchReplaceBlocks(llmOutput)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toEqual({search: 'const x = 1', replace: 'const x = 2'})
    expect(blocks[1]).toEqual({search: 'return x', replace: 'return x * 2'})
  })

  test('applies exact match cleanly', () => {
    const src = 'function add(a, b) {\n  return a - b\n}\n'
    const res = applySearchReplaceBlocks(src, [
      {search: '  return a - b', replace: '  return a + b'}
    ])
    expect(res.success).toBe(true)
    expect(res.applied).toBe(1)
    expect(res.strategyUsed).toEqual(['exact'])
    expect(res.content).toBe('function add(a, b) {\n  return a + b\n}\n')
  })

  test('parses and applies empty replacement block (line deletion without blank line)', () => {
    const llmOutput = [
      '<<<<<<< SEARCH',
      '  console.log("debug")',
      '=======',
      '>>>>>>> REPLACE'
    ].join('\n')
    expect(hasSearchReplaceBlocks(llmOutput)).toBe(true)
    const blocks = parseSearchReplaceBlocks(llmOutput)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toEqual({search: '  console.log("debug")', replace: ''})

    const src = 'function f() {\n  console.log("debug")\n  return 1\n}\n'
    const res = applySearchReplaceBlocks(src, blocks)
    expect(res.success).toBe(true)
    expect(res.content).toBe('function f() {\n\n  return 1\n}\n')
  })

  test('falls back to trimmed match and preserves target indentation', () => {
    const src = 'function f() {\n    const a = 1\n    return a\n}\n'
    const res = applySearchReplaceBlocks(src, [
      {search: '  const a = 1\n  return a', replace: '  const a = 42\n  return a'}
    ])
    expect(res.success).toBe(true)
    expect(res.strategyUsed).toEqual(['trimmed'])
    expect(res.content).toBe('function f() {\n    const a = 42\n    return a\n}\n')
  })

  test('falls back to normalized whitespace match', () => {
    const src = 'function f() {\n  const   total =  a + b\n}\n'
    const res = applySearchReplaceBlocks(src, [
      {search: 'const total = a + b', replace: 'const total = (a || 0) + (b || 0)'}
    ])
    expect(res.success).toBe(true)
    expect(res.strategyUsed).toEqual(['normalized'])
    expect(res.content).toContain('  const total = (a || 0) + (b || 0)')
  })

  test('rejects ambiguous duplicate matches safely', () => {
    const src = 'const x = 1\nconst y = 2\nconst x = 1\n'
    const res = applySearchReplaceBlocks(src, [
      {search: 'const x = 1', replace: 'const x = 99'}
    ])
    expect(res.success).toBe(false)
    expect(res.applied).toBe(0)
    expect(res.failed[0].reason).toMatch(/multiple locations/i)
  })

  test('preserves CRLF line endings when present', () => {
    const src = 'const a = 1\r\nconst b = 2\r\n'
    const res = applySearchReplaceBlocks(src, [
      {search: 'const b = 2', replace: 'const b = 3'}
    ])
    expect(res.success).toBe(true)
    expect(res.content).toBe('const a = 1\r\nconst b = 3\r\n')
  })
})

describe('Autofix multi-language context & ordering regressions', () => {
  test('detects language and containingFunction for Go, Rust, Java, Kotlin, C++, TSX', async () => {
    expect(detectLanguageFromFilename('App.tsx')).toBe('typescript')
    expect(detectLanguageFromFilename('handler.go')).toBe('go')
    expect(detectLanguageFromFilename('lib.rs')).toBe('rust')
    expect(detectLanguageFromFilename('Service.java')).toBe('java')
    expect(detectLanguageFromFilename('Repo.kt')).toBe('kotlin')
    expect(detectLanguageFromFilename('engine.cpp')).toBe('cpp')

    const files: Record<string, string> = {
      'handler.go': 'package main\n\nfunc HandleOrder(id string) error {\n\tif id == "" {\n\t\treturn nil\n\t}\n\treturn nil\n}\n',
      'lib.rs': 'pub fn process_token(tok: &\'static str) -> bool {\n    let ok = !tok.is_empty();\n    ok\n}\n',
      'Service.java': 'public class Service {\n  public int compute(int x) {\n    return x / 0;\n  }\n}\n',
      'Repo.kt': 'fun fetchUser(id: String): String {\n  return id.trim()\n}\n'
    }
    const mockCheckout: any = {
      getFile: async (name: string) => ({content: files[name], sha: 'abc'})
    }

    const goCtx = await extractIssueContextAPI(mockCheckout, {filename: 'handler.go', startLine: 5, endLine: 5})
    expect(goCtx?.language).toBe('go')
    expect(goCtx?.containingFunction?.name).toBe('HandleOrder')

    const rsCtx = await extractIssueContextAPI(mockCheckout, {filename: 'lib.rs', startLine: 2, endLine: 2})
    expect(rsCtx?.language).toBe('rust')
    expect(rsCtx?.containingFunction?.name).toBe('process_token')

    const javaCtx = await extractIssueContextAPI(mockCheckout, {filename: 'Service.java', startLine: 3, endLine: 3})
    expect(javaCtx?.language).toBe('java')
    expect(javaCtx?.containingFunction?.name).toBe('compute')

    const ktCtx = await extractIssueContextAPI(mockCheckout, {filename: 'Repo.kt', startLine: 2, endLine: 2})
    expect(ktCtx?.language).toBe('kotlin')
    expect(ktCtx?.containingFunction?.name).toBe('fetchUser')
  })

  test('buildAutofixPrompt instructs SEARCH/REPLACE format', () => {
    const prompt = buildAutofixPrompt(
      {
        filename: 'a.ts',
        language: 'typescript',
        targetLines: 'return a - b',
        surroundingContext: 'function add(a: number, b: number) {\n  return a - b\n}',
        containingFunction: {
          name: 'add',
          startLine: 1,
          endLine: 3,
          code: 'function add(a: number, b: number) {\n  return a - b\n}'
        }
      },
      {
        title: 'Wrong operator',
        description: 'Should add instead of subtract',
        severity: 'major',
        category: 'logic',
        lineStart: 2,
        lineEnd: 2
      }
    )
    expect(prompt.expectedFormat).toBe('search_replace')
    expect(prompt.systemPrompt).toContain('<<<<<<< SEARCH')
    expect(prompt.userPrompt).toContain('SEARCH/REPLACE')
  })

  test('applyPatchAPI handles line-insertion fallback without losing sync', async () => {
    const src = 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n'
    const mockCheckout: any = {
      getFile: async () => ({content: src, sha: 'abc'})
    }
    const res = await applyPatchAPI(mockCheckout, {
      filename: 'test.ts',
      lineStart: 2,
      lineEnd: 2,
      language: 'typescript',
      dryRun: true,
      newCode: 'const guard = true\nconst b = 2\nconst extra = 9\nconst c = 3'
    })
    expect(res.success).toBe(true)
    expect(res.modifiedContent).toContain('const guard = true')
    expect(res.modifiedContent).toContain('const a = 1')
    expect(res.modifiedContent).toContain('const d = 4')
  })

  test('processGroupedIssues preserves original order and overlays same-file patches', async () => {
    const fileA = [
      'export function alpha(x: number) {',
      '  return x - 1',
      '}',
      'export function beta(y: number) {',
      '  return y - 2',
      '}'
    ].join('\n')
    const mockCheckout: any = {
      getFile: async () => ({content: fileA, sha: 'sha1'})
    }
    const mockBot: any = {
      chat: async (prompt: string) => {
        if (prompt.includes('alpha')) {
          return ['<<<<<<< SEARCH\n  return x - 1\n=======\n  return x + 1\n>>>>>>> REPLACE']
        }
        return ['<<<<<<< SEARCH\n  return y - 2\n=======\n  return y + 2\n>>>>>>> REPLACE']
      }
    }
    const issues = [
      {
        issue: {title: 'alpha1', description: 'fix', severity: 'major' as const, category: 'logic' as const, lineStart: 2, lineEnd: 2},
        location: {filename: 'a.ts', startLine: 2, endLine: 2}
      },
      {
        issue: {title: 'beta1', description: 'fix', severity: 'major' as const, category: 'logic' as const, lineStart: 5, lineEnd: 5},
        location: {filename: 'a.ts', startLine: 5, endLine: 5}
      },
      {
        issue: {title: 'alpha2', description: 'fix', severity: 'minor' as const, category: 'logic' as const, lineStart: 2, lineEnd: 2},
        location: {filename: 'a.ts', startLine: 2, endLine: 2}
      }
    ]
    const results = await processGroupedIssues(
      issues,
      {apiCheckout: mockCheckout, dryRun: true},
      mockBot
    )
    expect(results.map(r => r.issue.title)).toEqual(['alpha1', 'beta1', 'alpha2'])
    expect(results.every(r => r.success)).toBe(true)
    const finalContent = results[0].patchResult?.modifiedContent || ''
    expect(finalContent).toContain('return x + 1')
    expect(finalContent).toContain('return y + 2')
  })

  test('extracts multi-line Go imports and includes CURRENT IMPORTS in autofix prompt', async () => {
    const goSrc = [
      'package exports',
      '',
      'import (',
      '\t"os"',
      '\t"path/filepath"',
      ')',
      '',
      'func ReadExportTemplate(baseDir string, name string) ([]byte, error) {',
      '\tfull := filepath.Join(baseDir, name)',
      '\treturn os.ReadFile(full)',
      '}'
    ].join('\n')
    const mockCheckout: any = {
      getFile: async () => ({content: goSrc, sha: 'go1'})
    }
    const ctx = await extractIssueContextAPI(mockCheckout, {
      filename: 'src/handler.go',
      startLine: 9,
      endLine: 10
    })
    expect(ctx?.imports).toContain('\t"os"')
    expect(ctx?.imports).toContain('\t"path/filepath"')
    expect(ctx?.imports).toContain(')')
    const prompt = buildAutofixPrompt(ctx!, {
      title: 'Path traversal',
      description: 'Validate baseDir containment',
      severity: 'major',
      category: 'security',
      lineStart: 9,
      lineEnd: 10
    })
    expect(prompt.userPrompt).toContain('CURRENT IMPORTS:')
    expect(prompt.userPrompt).toContain('"path/filepath"')
    expect(prompt.systemPrompt).toContain('NEVER append a duplicate function')
  })

  test('findNewDuplicateSymbols and applyPatchAPI reject accidental duplicate functions', async () => {
    const orig = 'export function applyPromo(a: number) {\n  return a\n}\n'
    const dup = orig + '\nexport function applyPromo(b: number) {\n  return b\n}\n'
    expect(findNewDuplicateSymbols(orig, dup, 'typescript')).toEqual(['applyPromo'])
    expect(findNewDuplicateSymbols(orig, orig, 'typescript')).toEqual([])

    const mockCheckout: any = {
      getFile: async () => ({content: orig, sha: 'ts1'})
    }
    const res = await applyPatchAPI(mockCheckout, {
      filename: 'orders.ts',
      lineStart: 1,
      lineEnd: 3,
      language: 'typescript',
      dryRun: true,
      newCode: '<<<<<<< SEARCH\n  return a\n=======\n  return a\n}\nexport function applyPromo(b: number) {\n  return b\n>>>>>>> REPLACE'
    })
    expect(res.success).toBe(false)
    expect(res.error).toMatch(/duplicate symbol/i)
  })

  test('processGroupedIssues never shifts line targets across earlier deletions in same file', async () => {
    const ordersTs = [
      'export function getOrders(id: string) {',
      '  // bug1',
      '  return id',
      '}',
      'export function calcTotal(a: number, b: number) {',
      '  // bug2',
      '  return a + b',
      '}',
      'export function applyPromo(sub: number, pct: number) {',
      '  return sub - pct',
      '}',
      'export function formatCurrency(n: number) {',
      '  return String(n)',
      '}'
    ].join('\n')
    const seenPrompts: string[] = []
    const mockCheckout: any = {
      getFile: async () => ({content: ordersTs, sha: 'ord1'})
    }
    const mockBot: any = {
      chat: async (prompt: string) => {
        seenPrompts.push(prompt)
        if (prompt.includes('Function: getOrders')) {
          return ['<<<<<<< SEARCH\n  // bug1\n  return id\n=======\n  return id.trim()\n>>>>>>> REPLACE']
        }
        if (prompt.includes('Function: calcTotal')) {
          return ['<<<<<<< SEARCH\n  // bug2\n  return a + b\n=======\n  return a - b\n>>>>>>> REPLACE']
        }
        return ['<<<<<<< SEARCH\n  return sub - pct\n=======\n  return Math.max(0, sub - Math.round((sub * pct) / 100))\n>>>>>>> REPLACE']
      }
    }
    const issues = [
      {
        issue: {title: 'bug1', description: 'fix', severity: 'major' as const, category: 'security' as const, lineStart: 2, lineEnd: 3},
        location: {filename: 'orders.ts', startLine: 2, endLine: 3}
      },
      {
        issue: {title: 'bug2', description: 'fix', severity: 'major' as const, category: 'logic' as const, lineStart: 6, lineEnd: 7},
        location: {filename: 'orders.ts', startLine: 6, endLine: 7}
      },
      {
        issue: {title: 'bug3', description: 'fix promo', severity: 'major' as const, category: 'logic' as const, lineStart: 10, lineEnd: 10},
        location: {filename: 'orders.ts', startLine: 10, endLine: 10}
      }
    ]
    const results = await processGroupedIssues(issues, {apiCheckout: mockCheckout, dryRun: true}, mockBot)
    expect(results.every(r => r.success)).toBe(true)
    expect(seenPrompts.some(p => p.includes('Function: applyPromo'))).toBe(true)
    expect(seenPrompts.some(p => p.includes('Function: formatCurrency'))).toBe(false)
    const final = results[0].patchResult?.patchedCode || ''
    expect(final.match(/function applyPromo/g)?.length).toBe(1)
    expect(final).toContain('Math.round((sub * pct) / 100)')
  })

  test('detectIssueMode classifies idempotency POST /orders as backend and avoids ranking jest.config.js first', () => {
    const mode = detectIssueMode(
      'Add idempotency key support to order creation',
      'Clients may retry POST /orders and return the cached order.'
    )
    expect(mode).toBe('backend')
    const picked = heuristicFileSelection(
      'Add idempotency key support to order creation',
      'POST /orders cached response',
      ['jest.config.js', 'src/orders.ts', 'src/routes/api.ts'],
      'performance'
    )
    expect(picked[0]).not.toBe('jest.config.js')
  })

  test('validatePatchedSyntax accurately classifies TS/JSON/Python/Go/Rust syntax', () => {
    expect(validatePatchedSyntax('export const x: number = 1;', 'typescript', 'a.ts')).toEqual({
      astValid: true,
      confidence: 'strong'
    })
    const badTs = validatePatchedSyntax('export const x = (;', 'typescript', 'b.ts')
    expect(badTs.astValid).toBe(false)
    expect(badTs.confidence).toBe('failed')

    expect(validatePatchedSyntax('{"ok": true}', 'json', 'a.json')).toEqual({
      astValid: true,
      confidence: 'strong'
    })
    expect(validatePatchedSyntax('{"ok": }', 'json', 'a.json').confidence).toBe('failed')

    expect(
      validatePatchedSyntax('def ok(x: int) -> int:\n    return x + 1\n', 'python', 'a.py')
    ).toEqual({astValid: true, confidence: 'partial'})

    expect(
      validatePatchedSyntax("pub fn ok(s: &'static str) -> usize { s.len() }", 'rust', 'lib.rs')
    ).toEqual({astValid: true, confidence: 'partial'})

    expect(
      validatePatchedSyntax('func broken() { return 1', 'go', 'main.go').confidence
    ).toBe('failed')
  })
})
