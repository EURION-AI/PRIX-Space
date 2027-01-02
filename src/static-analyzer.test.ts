import {
  scanForSecrets,
  analyzeStatic,
  formatStaticAnalysisFindings
} from './static-analyzer'

describe('static-analyzer', () => {
  test('detects hardcoded AWS, GitHub, and OpenRouter/OpenAI keys', () => {
    const fakeAws = 'AKIA' + '1234567890ABCDEF'
    const fakeGh = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0'
    const fakeSk = 'sk-or-v1-' + 'abcdefghijklmnopqrstuvwxyz123456'

    const findings = scanForSecrets(
      `const a = "${fakeAws}"\nconst b = "${fakeGh}"\nconst c = "${fakeSk}"`
    )
    expect(findings.length).toBeGreaterThanOrEqual(3)
    expect(findings.every(f => f.tool === 'secrets')).toBe(true)
    expect(findings.every(f => f.severity === 'error')).toBe(true)
  })

  test('ignores obvious placeholder examples', () => {
    const findings = scanForSecrets('OPENROUTER_API_KEY=your_openrouter_api_key_here')
    expect(findings).toHaveLength(0)
  })

  test('detects SQL injection, eval, and dangerouslySetInnerHTML in TS', async () => {
    const code = [
      'const q = `SELECT * FROM users WHERE id = ${userId}`',
      'const out = eval(input)',
      'return <div dangerouslySetInnerHTML={{__html: raw}} />'
    ].join('\n')

    const res = await analyzeStatic(code, 'src/db.tsx')
    const rules = res.findings.map(f => f.rule)
    expect(rules).toContain('sql-injection')
    expect(rules).toContain('no-eval')
    expect(rules).toContain('xss-dangerously-set-html')
  })

  test('detects unsafe Python deserialization', async () => {
    const code = 'obj = pickle.loads(data)\ncfg = yaml.load(raw)\ncfg2 = yaml.load(raw, Loader=yaml.Loader)'
    const res = await analyzeStatic(code, 'app.py')
    const rules = res.findings.map(f => f.rule)
    expect(rules.filter(r => r === 'unsafe-deserialization').length).toBe(3)
  })

  test('detects unrounded floating-point currency/fee multiplication in JS/TS', async () => {
    const bad = 'export function calcFee(amountMajor, feeRate) { return amountMajor * feeRate }'
    const good = 'export function calcFee(amountMajor, feeRate) { return Math.round(amountMajor * feeRate) }'
    expect((await analyzeStatic(bad, 'src/disbursementQueue.ts')).findings.map(f => f.rule)).toContain('unrounded-currency-math')
    expect((await analyzeStatic(good, 'src/disbursementQueue.ts')).findings.map(f => f.rule)).not.toContain('unrounded-currency-math')
  })

  test('formats findings cleanly for prompt injection', () => {
    expect(formatStaticAnalysisFindings([])).toContain('No secrets')
    const out = formatStaticAnalysisFindings([
      {line: 12, severity: 'error', message: 'Boom', rule: 'no-eval', tool: 'heuristic'}
    ])
    expect(out).toContain('ERROR [heuristic] line 12 [no-eval]: Boom')
  })

  test('detects timing-unsafe HMAC, token storage, query token, unbounded retry, proto pollution, path traversal, unencoded query, and HTML XSS', async () => {
    const hmacCode = [
      "const crypto = require('node:crypto')",
      "const expected = crypto.createHmac('sha256', secret).update(body).digest('hex')",
      'return expected === signature'
    ].join('\n')
    expect((await analyzeStatic(hmacCode, 'src/webhook.js')).findings.map(f => f.rule)).toContain(
      'timing-unsafe-comparison'
    )

    const sessionCode = [
      "globalThis.localStorage?.setItem('auth_token', token)",
      'const u = `${base}/dl?token=${encodeURIComponent(token)}`',
      'while (true) { try { return await client.get() } catch { continue } }',
      'for (const key of Object.keys(incoming)) { target[key] = incoming[key]; mergeState(target[key], incoming[key]) }'
    ].join('\n')
    const sessionRules = (await analyzeStatic(sessionCode, 'src/client-session.js')).findings.map(f => f.rule)
    expect(sessionRules).toEqual(
      expect.arrayContaining([
        'insecure-token-storage',
        'token-in-query-string',
        'unbounded-retry-loop',
        'prototype-pollution-risk'
      ])
    )

    const apiCode = "const header = fs.readFileSync(path.join('/app/exports', template), 'utf8')"
    expect((await analyzeStatic(apiCode, 'src/routes/api.js')).findings.map(f => f.rule)).toContain(
      'path-traversal'
    )

    const proxyCode = "const p = `/admin/export-orders?template=${query.template || 'default.csv'}`"
    expect((await analyzeStatic(proxyCode, 'src/routes/proxy.js')).findings.map(f => f.rule)).toContain(
      'unencoded-query-param'
    )

    const htmlCode = 'return `<div class="preview" data-code="${code}">${note}</div>`'
    expect((await analyzeStatic(htmlCode, 'src/views/banner.js')).findings.map(f => f.rule)).toContain(
      'xss-template-html'
    )
  })

  test('avoids false positives on safe patterns and test files', async () => {
    const safeHmac = [
      "const crypto = require('node:crypto')",
      "const expected = crypto.createHmac('sha256', secret).update(body).digest()",
      'return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)'
    ].join('\n')
    expect((await analyzeStatic(safeHmac, 'src/safe.js')).findings).toHaveLength(0)

    const nullCheckHmac = [
      "const crypto = require('node:crypto')",
      "const expected = crypto.createHmac('sha256', secret).update(body).digest('hex')",
      'if (signature === undefined || signature === null) return false'
    ].join('\n')
    expect((await analyzeStatic(nullCheckHmac, 'src/nullcheck.js')).findings).toHaveLength(0)

    const safeStorage = "globalThis.localStorage?.setItem('theme_mode', 'dark')"
    expect((await analyzeStatic(safeStorage, 'src/prefs.js')).findings).toHaveLength(0)

    const safeHtml = 'return `<span class="badge">${escapeHtml(label)}</span>`'
    expect((await analyzeStatic(safeHtml, 'src/badge.js')).findings).toHaveLength(0)

    const safeMerge = [
      "const BLOCKED = new Set(['__proto__', 'constructor', 'prototype'])",
      'for (const key of Object.keys(incoming)) { if (BLOCKED.has(key)) continue; target[key] = merge(target[key], incoming[key]) }'
    ].join('\n')
    expect((await analyzeStatic(safeMerge, 'src/merge.js')).findings).toHaveLength(0)

    const testHtml = 'const html = `<div class="preview">${raw}</div>`'
    expect((await analyzeStatic(testHtml, 'tests/banner.test.js')).findings).toHaveLength(0)
  })

  test('runs deterministic SQL migration checks (missing RLS, DROP TABLE, SECURITY DEFINER)', async () => {
    const sql = [
      'CREATE TABLE public.qa_settlements (',
      '  id uuid PRIMARY KEY',
      ');',
      'DROP TABLE public.legacy_ledger;'
    ].join('\n')
    const res = await analyzeStatic(sql, 'supabase/migrations/20261231_settlements.sql')
    const rules = res.findings.map(f => f.rule)
    expect(rules).toContain('sql-rls')
    expect(rules).toContain('sql-migration-safety')
    expect(res.findings.find(f => f.rule === 'sql-rls')?.severity).toBe('error')
    expect(res.findings.find(f => f.rule === 'sql-rls')?.line).toBe(1)
  })

  test('catches grossDollars * commissionRate unrounded float currency math', async () => {
    const tsCode = [
      'export function calcCommission(grossDollars: number, commissionRate: number): number {',
      '  return grossDollars * commissionRate;',
      '}'
    ].join('\n')
    const res = await analyzeStatic(tsCode, 'src/refundBatcher.ts')
    expect(res.findings.map(f => f.rule)).toContain('unrounded-currency-math')
  })

  test('catches Python Optional[str] .strip() without isinstance(x, str) guard', async () => {
    const unsafePy = [
      'def parse_channel_filter(channel: Optional[str]) -> Optional[str]:',
      '    if channel is None:',
      '        return None',
      '    return channel.strip().lower()'
    ].join('\n')
    const safePy = [
      'def parse_channel_filter(channel: Optional[str]) -> Optional[str]:',
      '    if channel is None:',
      '        return None',
      '    if not isinstance(channel, str):',
      '        raise TypeError("channel must be str")',
      '    return channel.strip().lower()'
    ].join('\n')
    expect((await analyzeStatic(unsafePy, 'services/r4_hmac_verifier.py')).findings.map(f => f.rule)).toContain(
      'py-optional-str-missing-isinstance'
    )
    expect((await analyzeStatic(safePy, 'services/r4_hmac_verifier.py')).findings.map(f => f.rule)).not.toContain(
      'py-optional-str-missing-isinstance'
    )
  })

  test('ignores Postgres double-dollar parameter placeholders like LIMIT $${params.length}', async () => {
    const safeSql = 'const sql = `SELECT * FROM orders ORDER BY created_at DESC LIMIT $${params.length}`'
    expect((await analyzeStatic(safeSql, 'src/orderSearch.js')).findings.map(f => f.rule)).not.toContain(
      'sql-injection'
    )
    const unsafeSql = 'const sql = `SELECT * FROM orders LIMIT ${limit}`'
    expect((await analyzeStatic(unsafeSql, 'src/orderSearch.js')).findings.map(f => f.rule)).toContain(
      'sql-injection'
    )
  })

  test('catches parenthesized currency rate math, ReDoS regexes, and nested O(n^2) loops', async () => {
    const payoutTs = [
      'export function calcNet(payoutAmount: number, feeRate: number) {',
      '  const raw = payoutAmount * (1 - feeRate)',
      '  return raw // caller might Math.round later',
      '}'
    ].join('\n')
    expect((await analyzeStatic(payoutTs, 'src/r5_ledger_payout.ts')).findings.map(f => f.rule)).toContain(
      'unrounded-currency-math'
    )

    const redosJs = 'const emailRegex = /^([a-zA-Z0-9._-]+)+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$/'
    expect((await analyzeStatic(redosJs, 'src/r5_merge_profile.js')).findings.map(f => f.rule)).toContain(
      'redos-regex'
    )

    const nestedGo = [
      'func findDupes(items []string) []string {',
      '  for _, a := range items {',
      '    for _, b := range items {',
      '      if a == b { _ = b }',
      '    }',
      '  }',
      '  return nil',
      '}'
    ].join('\n')
    expect((await analyzeStatic(nestedGo, 'go_r5/cache_index.go')).findings.map(f => f.rule)).toContain(
      'quadratic-loop'
    )
  })
})
