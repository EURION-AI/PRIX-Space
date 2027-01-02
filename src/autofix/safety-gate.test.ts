import {describe, expect, jest, test} from '@jest/globals'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {spawnSync} from 'child_process'

jest.mock('../bot', () => ({
  Bot: jest.fn(),
  AllModelsFailedError: class extends Error {}
}))
import {
  assertLedgerInvariant,
  buildLedgerSummary,
  captureBaselineTestState,
  classifyConfidenceLevel,
  detectBreakingOrIntentionalChange,
  detectPartialFollowupNote,
  detectTestRunner,
  findUncalledAddedHelpers,
  parseFailingTests,
  renderLedgerMarkdown,
  runClassSpecificPostChecks,
  runSyntaxGate,
  runTestGate,
  runTypecheckGate,
  verifyPatchTargetsLocation
} from './safety-gate'
import {runChunkedAutofix} from '../webhooks/fix-command'
import type {ApiCheckout} from '../api-checkout'

function initTempGitRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prix-gate-test-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), {recursive: true})
    fs.writeFileSync(abs, content, 'utf8')
  }
  const run = (args: string[]) => {
    const res = spawnSync('git', args, {cwd: dir, encoding: 'utf8'})
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  run(['init'])
  run(['config', 'user.name', 'test'])
  run(['config', 'user.email', 'test@example.com'])
  run(['add', '.'])
  run(['commit', '-m', 'initial'])
  return dir
}

describe('autofix safety-gate & ledger', () => {
  test('decouples confidence from severity', () => {
    expect(classifyConfidenceLevel(0.95, true)).toBe('high')
    expect(classifyConfidenceLevel(0.3, true)).toBe('high')
    expect(classifyConfidenceLevel(0.85, false)).toBe('high')
    expect(classifyConfidenceLevel(0.65, false)).toBe('medium')
    expect(classifyConfidenceLevel(0.4, false)).toBe('low')
  })

  test('detects breaking route renames and contract changes as needs_human', () => {
    const route = detectBreakingOrIntentionalChange(
      'Route rename breaks consumer',
      'POST /refund -> POST /refunds breaks existing callers.'
    )
    expect(route.needsHuman).toBe(true)
    expect(route.reason).toBe('ambiguous_contract')
    expect(route.suggestion).toMatch(/deprecation alias/i)

    const statusBreak = detectBreakingOrIntentionalChange(
      'Breaking API response change',
      'Status code 201 -> 200 on subscribe endpoint.'
    )
    expect(statusBreak.needsHuman).toBe(true)

    const normal = detectBreakingOrIntentionalChange(
      'Missing status.strip()',
      'Whitespace around status causes mismatch.'
    )
    expect(normal.needsHuman).toBe(false)
  })

  test('detects partial follow-up notes for locks/IDOR/migrations', () => {
    expect(
      detectPartialFollowupNote('Race condition', 'Needs a distributed lock on PayoutStore.')
    ).toMatch(/lock/i)
    expect(
      detectPartialFollowupNote('Missing null check', 'Guard against undefined input.')
    ).toBeNull()
  })

  test('class-specific post-checks enforce SQLi, SECURITY DEFINER, and HMAC rules', () => {
    // SQLi
    const sqliBad = runClassSpecificPostChecks(
      'SQL Injection',
      'User input interpolated into SQL query',
      'const q = `SELECT * FROM t WHERE id = ${id}`',
      'const q = `SELECT * FROM t WHERE id = ${id.trim()}`',
      'typescript'
    )
    expect(sqliBad.passed).toBe(false)

    const sqliParam = runClassSpecificPostChecks(
      'SQL Injection',
      'User input interpolated into SQL query',
      'const q = `SELECT * FROM t WHERE id = ${id}`',
      'const q = await db.query("SELECT * FROM t WHERE id = $1", [id])',
      'typescript'
    )
    expect(sqliParam.passed).toBe(true)

    const sqliComment = runClassSpecificPostChecks(
      'SQL Injection',
      'User input interpolated into SQL query',
      'return `SELECT * FROM t WHERE id = \'${id}\'`',
      '// SECURITY: migrate callers to parameterized queries\nreturn `SELECT * FROM t WHERE id = \'${id.replace(/\'/g, "\'\'")}\'`',
      'typescript'
    )
    expect(sqliComment.passed).toBe(true)

    // SECURITY DEFINER
    const definerBad = runClassSpecificPostChecks(
      'SECURITY DEFINER EXECUTE exposure',
      'Function exposes EXECUTE to PUBLIC, anon',
      'CREATE FUNCTION fn() RETURNS void SECURITY DEFINER AS $$ BEGIN END; $$ LANGUAGE plpgsql;',
      'CREATE FUNCTION fn() RETURNS void SECURITY DEFINER SET search_path = public AS $$ BEGIN END; $$ LANGUAGE plpgsql;',
      'sql'
    )
    expect(definerBad.passed).toBe(false)

    const definerGood = runClassSpecificPostChecks(
      'SECURITY DEFINER EXECUTE exposure',
      'Function exposes EXECUTE to PUBLIC, anon',
      'CREATE FUNCTION fn() RETURNS void SECURITY DEFINER AS $$ BEGIN END; $$ LANGUAGE plpgsql;',
      'CREATE FUNCTION fn() RETURNS void SECURITY DEFINER SET search_path = public AS $$ BEGIN END; $$ LANGUAGE plpgsql;\nREVOKE EXECUTE ON FUNCTION fn() FROM PUBLIC, anon;',
      'sql'
    )
    expect(definerGood.passed).toBe(true)

    // Timing-unsafe HMAC comparison
    const hmacBad = runClassSpecificPostChecks(
      'Timing-unsafe HMAC comparison',
      'Uses == on HMAC digest instead of constant-time compare',
      'return sig == expected',
      'return str(sig) == str(expected)',
      'python'
    )
    expect(hmacBad.passed).toBe(false)

    const hmacGood = runClassSpecificPostChecks(
      'Timing-unsafe HMAC comparison',
      'Uses == on HMAC digest instead of constant-time compare',
      'return sig == expected',
      'return hmac.compare_digest(sig, expected)',
      'python'
    )
    expect(hmacGood.passed).toBe(true)
  })

  test('parseFailingTests extracts TAP, Node 20 spec, and pytest failures accurately', () => {
    const tap = 'ok 1 - auth\nnot ok 2 - health, login, product listing\n  ---\n'
    expect(parseFailingTests(tap, 'node --test')).toEqual(['health, login, product listing'])

    const spec = '✖ product listing (12.3ms)\n✔ auth (2.1ms)\n✖ failing tests:'
    expect(parseFailingTests(spec, 'node --test')).toEqual(['product listing'])

    const py = 'FAILED tests/test_pay.py::test_hmac - AssertionError\nERROR tests/test_db.py::test_rls'
    expect(parseFailingTests(py, 'pytest')).toEqual(['tests/test_pay.py::test_hmac', 'tests/test_db.py::test_rls'])
  })

  test('baseline-relative test gate allows pre-existing failures, catches new failures, and skips unrelated languages', () => {
    const repoDir = initTempGitRepo({
      'package.json': JSON.stringify({
        name: 'baseline-qa',
        scripts: {test: 'node --test'}
      }),
      'app.test.js': [
        "const test = require('node:test')",
        "const assert = require('node:assert')",
        "test('preexisting broken route', () => assert.strictEqual(1, 2))",
        "test('passing math', () => assert.strictEqual(2 + 2, 4))"
      ].join('\n'),
      'worker.py': 'def verify(a, b):\n    return a == b\n'
    })
    try {
      const runner = detectTestRunner(repoDir)
      expect(runner?.runner).toBe('node --test')

      const baseline = captureBaselineTestState(repoDir, runner)
      expect(baseline.ran).toBe(true)
      expect(baseline.passed).toBe(false)
      expect(baseline.failingTests.size).toBeGreaterThanOrEqual(1)

      // Unrelated Python file skips node --test completely
      const pyGate = runTestGate(repoDir, runner, {baseline, language: 'python'})
      expect(pyGate.passed).toBe(true)
      expect(pyGate.ran).toBe(false)

      // JS fix with same pre-existing failure passes (0 new failures vs baseline)
      const sameFailGate = runTestGate(repoDir, runner, {baseline, language: 'javascript'})
      expect(sameFailGate.passed).toBe(true)

      // Introducing a NEW failing JS test MUST fail the gate
      fs.writeFileSync(
        path.join(repoDir, 'app.test.js'),
        [
          "const test = require('node:test')",
          "const assert = require('node:assert')",
          "test('preexisting broken route', () => assert.strictEqual(1, 2))",
          "test('passing math', () => assert.strictEqual(2 + 2, 5))"
        ].join('\n'),
        'utf8'
      )
      const newFailGate = runTestGate(repoDir, runner, {baseline, language: 'javascript'})
      expect(newFailGate.passed).toBe(false)
      expect(newFailGate.error).toMatch(/new test failure/i)
    } finally {
      fs.rmSync(repoDir, {recursive: true, force: true})
    }
  })

  test('syntax gate catches broken JS and SQL syntax', () => {
    expect(runSyntaxGate(process.cwd(), 'a.js', 'function f( { return 1', 'javascript').passed).toBe(false)
    expect(runSyntaxGate(process.cwd(), 'a.sql', "CREATE TABLE x (id int;", 'sql').passed).toBe(false)
    expect(runSyntaxGate(process.cwd(), 'a.sql', "CREATE TABLE x (id int);", 'sql').passed).toBe(true)
  })

  test('ledger invariant throws on mismatch and markdown renders --all hint only in default mode', () => {
    const summary = buildLedgerSummary([
      {
        id: '1',
        filename: 'a.ts',
        startLine: 10,
        endLine: 10,
        severity: 'minor',
        confidence: 0.9,
        confidenceLabel: 'high',
        title: 'Strip status',
        status: 'fixed',
        commitSha: 'abc1234'
      },
      {
        id: '2',
        filename: 'b.ts',
        startLine: 20,
        endLine: 20,
        severity: 'major',
        confidence: 0.4,
        confidenceLabel: 'low',
        title: 'Possible leak',
        status: 'skipped',
        reason: 'low_confidence'
      }
    ])
    expect(summary.invariantOk).toBe(true)
    const defaultMd = renderLedgerMarkdown(summary, 'default')
    expect(defaultMd).toContain('fixed (1) + partial (0) + needs_human (0) + skipped (1) = total (2)')
    expect(defaultMd).toContain('!prix fix --all')
    expect(renderLedgerMarkdown(summary, 'all')).not.toContain('!prix fix --all')

    expect(() =>
      assertLedgerInvariant({...summary, total: 5})
    ).toThrow(/invariant violated/i)
  })

  test('runChunkedAutofix commits per finding, retries post-check failures, reverts broken patches, and enforces 100% ledger', async () => {
    const repoDir = initTempGitRepo({
      'src/status.js': 'function normalizeStatus(s) {\n  return s.toLowerCase()\n}\nmodule.exports = {normalizeStatus}\n',
      'src/hmac.js': 'const crypto = require("crypto")\nfunction verifySig(a, b) {\n  return a === b\n}\nmodule.exports = {verifySig}\n',
      'src/broken.js': 'function calc(x) {\n  return x + 1\n}\nmodule.exports = {calc}\n'
    })

    const hmacCalls: string[] = []
    let brokenCalls = 0
    const mockBot = {
      chat: async (prompt: string) => {
        if (prompt.includes('normalizeStatus')) {
          return [
            '<<<<<<< SEARCH\n  return s.toLowerCase()\n=======\n  return s.trim().toLowerCase()\n>>>>>>> REPLACE',
            {}
          ]
        }
        if (prompt.includes('verifySig')) {
          hmacCalls.push(prompt)
          if (hmacCalls.length === 1) {
            // First attempt fails constant-time post-check
            return [
              '<<<<<<< SEARCH\n  return a === b\n=======\n  return String(a) === String(b)\n>>>>>>> REPLACE',
              {}
            ]
          }
          // Retry sees validation feedback and uses crypto.timingSafeEqual
          return [
            '<<<<<<< SEARCH\n  return a === b\n=======\n  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))\n>>>>>>> REPLACE',
            {}
          ]
        }
        if (prompt.includes('calc')) {
          brokenCalls++
          // Always returns broken syntax -> must be auto-reverted & skipped
          return [
            '<<<<<<< SEARCH\n  return x + 1\n=======\n  return ((x + 1\n>>>>>>> REPLACE',
            {}
          ]
        }
        return ['', {}]
      }
    }

    try {
      const {ledger, commitCount} = await runChunkedAutofix({
        workingDir: repoDir,
        summaryContext: 'Issues detected: 6',
        summaryTotalFindings: 6,
        mode: 'default',
        llmClient: mockBot,
        baseCheckout: {} as ApiCheckout,
        suggestions: [
          {
            filename: 'src/status.js',
            startLine: 2,
            endLine: 2,
            severity: 'minor',
            confidence: 0.95,
            deterministic: true,
            description: 'Missing trim(): status should be trimmed before normalizing.'
          },
          {
            filename: 'src/hmac.js',
            startLine: 3,
            endLine: 3,
            severity: 'critical',
            confidence: 0.95,
            description: 'Timing-unsafe HMAC comparison: uses === instead of constant-time compare.'
          },
          {
            filename: 'src/broken.js',
            startLine: 2,
            endLine: 2,
            severity: 'major',
            confidence: 0.9,
            description: 'Broken math: return value is wrong.'
          },
          {
            filename: 'src/api.js',
            startLine: 10,
            endLine: 10,
            severity: 'major',
            confidence: 0.9,
            description: 'Route rename: POST /refund -> POST /refunds breaks consumers.'
          },
          {
            filename: 'src/status.js',
            startLine: 2,
            endLine: 2,
            severity: 'minor',
            confidence: 0.4,
            description: 'Low confidence style check: consider extra validation.'
          }
        ]
      })

      expect(ledger.total).toBe(6)
      expect(ledger.fixed).toBe(2)
      expect(ledger.needsHuman).toBe(1)
      expect(ledger.skipped).toBe(3)
      expect(ledger.invariantOk).toBe(true)
      expect(commitCount).toBe(2)

      // Retry received validation error feedback
      expect(hmacCalls).toHaveLength(2)
      expect(hmacCalls[1]).toContain('PREVIOUS ATTEMPT FAILED VALIDATION')
      expect(hmacCalls[1]).toContain('timingSafeEqual')

      // Broken patch retried once, reverted cleanly, and never committed
      expect(brokenCalls).toBe(2)
      expect(fs.readFileSync(path.join(repoDir, 'src/broken.js'), 'utf8')).toContain('return x + 1')

      const byTitle = new Map(ledger.entries.map(e => [e.title, e]))
      expect(byTitle.get('Missing trim()')?.status).toBe('fixed')
      expect(byTitle.get('Missing trim()')?.commitSha).toBeTruthy()
      expect(byTitle.get('Timing-unsafe HMAC comparison')?.status).toBe('fixed')
      expect(byTitle.get('Broken math')?.status).toBe('skipped')
      expect(byTitle.get('Broken math')?.reason).toMatch(/syntax_error|patch_failed/)
      expect(byTitle.get('Route rename')?.status).toBe('needs_human')
      expect(byTitle.get('Low confidence style check')?.reason).toBe('low_confidence')
      expect(byTitle.get('Summary-only finding #1')?.reason).toBe('not_posted_inline')

      // Git history has initial commit + 2 atomic finding commits
      const logOut = spawnSync('git', ['log', '--oneline'], {
        cwd: repoDir,
        encoding: 'utf8'
      }).stdout.trim()
      expect(logOut.split('\n')).toHaveLength(3)

      // --all mode attempts low-confidence findings too (still skipping route renames)
      const allRun = await runChunkedAutofix({
        workingDir: repoDir,
        summaryContext: '',
        mode: 'all',
        llmClient: {
          chat: async () => [
            '<<<<<<< SEARCH\n  return s.trim().toLowerCase()\n=======\n  return String(s || "").trim().toLowerCase()\n>>>>>>> REPLACE',
            {}
          ]
        },
        baseCheckout: {} as ApiCheckout,
        suggestions: [
          {
            filename: 'src/status.js',
            startLine: 2,
            endLine: 2,
            severity: 'minor',
            confidence: 0.4,
            description: 'Low confidence guard: handle non-string input.'
          },
          {
            filename: 'src/api.js',
            startLine: 10,
            endLine: 10,
            severity: 'major',
            confidence: 0.9,
            description: 'Route rename: POST /refund -> POST /refunds breaks consumers.'
          }
        ]
      })
      expect(allRun.ledger.fixed).toBe(1)
      expect(allRun.ledger.needsHuman).toBe(1)
      expect(allRun.ledger.skipped).toBe(0)
      expect(allRun.ledger.invariantOk).toBe(true)
    } finally {
      fs.rmSync(repoDir, {recursive: true, force: true})
    }
  })

  test('detectPartialFollowupNote marks TOCTOU without atomic lock as partial and clears when locked', () => {
    const title = 'Non-atomic check-then-payout allows duplicate refunds'
    const desc = 'Checks isAlreadyRefunded(jobId) then calls sendPayout(jobId, amountCents).'
    const orig = 'if (await isAlreadyRefunded(jobId)) return\nawait sendPayout(jobId, amountCents)'
    const weakPatch = 'if (await isAlreadyRefunded(jobId)) return\ntry { await sendPayout(jobId, amountCents) } catch {}'
    const strongPatch = 'await withTransaction(async c => { await c.query("SELECT id FROM jobs WHERE id=$1 FOR UPDATE", [jobId]); await sendPayout(jobId, amountCents) })'

    expect(detectPartialFollowupNote(title, desc, orig, weakPatch)).toContain('atomic lock')
    expect(detectPartialFollowupNote(title, desc, orig, strongPatch)).toBeNull()
  })

  test('runClassSpecificPostChecks accepts REVOKE ALL already present in patchedCode for SECURITY DEFINER', () => {
    const orig = 'CREATE FUNCTION public.requeue() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END; $$;\nREVOKE ALL ON FUNCTION public.requeue() FROM PUBLIC, anon;'
    const patched = 'CREATE FUNCTION public.requeue() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN IF auth.uid() IS NULL THEN RAISE EXCEPTION \'auth\'; END IF; END; $$;\nREVOKE ALL ON FUNCTION public.requeue() FROM PUBLIC, anon;'
    const res = runClassSpecificPostChecks(
      'SECURITY DEFINER function allows unauthorized EXECUTE from PUBLIC and anon',
      'Missing auth check and revoke.',
      orig,
      patched,
      'sql'
    )
    expect(res.passed).toBe(true)
  })

  test('verifyPatchTargetsLocation rejects off-target edits and findUncalledAddedHelpers catches dead helpers', () => {
    const orig = Array.from({length: 40}, (_, i) => `const line${i + 1} = ${i + 1}`).join('\n')
    const offTarget = orig.replace('const line5 = 5', 'const line5 = 999')
    const badLoc = verifyPatchTargetsLocation(orig, offTarget, 35, 35, {
      containingFunction: {startLine: 30, endLine: 40, name: 'normalizeTag'}
    })
    expect(badLoc.passed).toBe(false)
    expect(badLoc.reason).toContain('Off-target patch')

    const onTarget = orig.replace('const line35 = 35', 'const line35 = 0')
    expect(
      verifyPatchTargetsLocation(orig, onTarget, 35, 35, {
        containingFunction: {startLine: 30, endLine: 40, name: 'normalizeTag'}
      }).passed
    ).toBe(true)

    const pyOrig = 'def export_csv(rows):\n    return [int(r.get("total", 0)) for r in rows]\n'
    const pyDeadHelper =
      'def export_csv(rows):\n    def _safe_int(v):\n        return int(v or 0)\n    return [int(r.get("total", 0)) for r in rows]\n'
    const pyUsedHelper =
      'def export_csv(rows):\n    def _safe_int(v):\n        return int(v or 0)\n    return [_safe_int(r.get("total", 0)) for r in rows]\n'
    expect(findUncalledAddedHelpers(pyOrig, pyDeadHelper, 'python')).toEqual(['_safe_int'])
    expect(findUncalledAddedHelpers(pyOrig, pyUsedHelper, 'python')).toEqual([])
  })

  test('runTypecheckGate catches newly introduced TS union errors without local tsconfig', () => {
    const orig = [
      "interface PayoutOutcome { status: 'settled' | 'duplicate' | 'invalid'; amount: number }",
      'export function runPayout(ok: boolean): PayoutOutcome {',
      "  return ok ? { status: 'settled', amount: 10 } : { status: 'invalid', amount: 0 }",
      '}'
    ].join('\n')
    const bad = orig.replace("status: 'invalid'", "status: 'failed'")
    const good = orig.replace(
      "status: 'settled' | 'duplicate' | 'invalid'",
      "status: 'settled' | 'duplicate' | 'invalid' | 'failed'"
    ).replace("status: 'invalid'", "status: 'failed'")

    const badRes = runTypecheckGate('src/ledger.ts', orig, bad, 'typescript')
    expect(badRes.passed).toBe(false)
    expect(badRes.tool).toBe('ts-typecheck')
    expect(badRes.error).toContain('TS2322')
    expect(runTypecheckGate('src/ledger.ts', orig, good, 'typescript').passed).toBe(true)
  })

  test('SQLi post-check accepts valid ORDER BY allowlists', () => {
    const orig = 'const sql = `SELECT * FROM orders ORDER BY ${sortCol} ${dir}`'
    const patched = [
      "const ALLOWED_SORT = new Set(['created_at', 'total_minor'])",
      "const safeCol = ALLOWED_SORT.has(sortCol) ? sortCol : 'created_at'",
      "const safeDir = dir === 'ASC' ? 'ASC' : 'DESC'",
      'const sql = `SELECT * FROM orders ORDER BY ${safeCol} ${safeDir}`'
    ].join('\n')
    const res = runClassSpecificPostChecks(
      'SQL Injection in ORDER BY',
      'User input interpolated into SQL ORDER BY clause',
      orig,
      patched,
      'javascript'
    )
    expect(res.passed).toBe(true)
  })

  test('runChunkedAutofix preserves explicit suggestion.title containing colons', async () => {
    const repoDir = initTempGitRepo({
      'src/jwt.js': 'function verify(t) { return t }\nmodule.exports = {verify}\n'
    })
    try {
      const {ledger} = await runChunkedAutofix({
        workingDir: repoDir,
        summaryContext: '',
        mode: 'default',
        llmClient: {chat: async () => ['', {}]},
        baseCheckout: {} as ApiCheckout,
        suggestions: [
          {
            filename: 'src/jwt.js',
            startLine: 1,
            endLine: 1,
            title: "JWT 'alg: none' bypass",
            description: "JWT 'alg: none' bypass: accepts unsigned tokens.",
            severity: 'critical',
            confidence: 0.95
          }
        ]
      })
      expect(ledger.entries[0].title).toBe("JWT 'alg: none' bypass")
    } finally {
      fs.rmSync(repoDir, {recursive: true, force: true})
    }
  })
})
