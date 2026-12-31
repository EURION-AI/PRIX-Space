import {
  splitPatch,
  patchStartEndLine,
  cleanAndCondenseHunk,
  parsePatch,
  isSmallNonLogicHunk,
  validateLineRange
} from './review/patch-parser'
import {
  isGeneratedFile,
  getFilePriority,
  isDiffTooLarge,
  isTotalDiffTooLarge,
  generateIgnoredFileNotice,
  logIgnoredFile,
  logTokenSavings,
  resetFilterMetrics,
  filterMetrics
} from './generated-filter'
import {
  shouldSkipDiff,
  hashString,
  getCachedResponse,
  setCachedResponse,
  getCachedValidation,
  setCachedValidation,
  markFailedFix,
  hasFailedFix,
  clearFailedFixCache,
  evictExpiredCache
} from './review/cache'
import {parseHunks} from './diff-utils'
import {buildRelatedContext} from './cross-file-context'
import {
  extractFunctionName,
  extractCodeContext,
  generateEliteAIPrompt,
  mapConfidence,
  formatValidationCompact,
  getIssueTypeLabel,
  generateMinimalDiff,
  generateCleanImpact,
  generateMasterAIPrompt
} from './commenter/formatting'
import {verifyIssues} from './verifier'
import {Commenter} from './commenter'
import {COMMIT_ID_START_TAG, COMMIT_ID_END_TAG} from './templates'
import {als} from './context'

describe('robustness regressions', () => {
  describe('patch-parser', () => {
    it('handles 1-line git hunks without ,count', () => {
      const patch = '@@ -5 +5 @@\n-const a = 1\n+const a = 2'
      const hunks = splitPatch(patch)
      expect(hunks).toHaveLength(1)
      expect(patchStartEndLine(hunks[0])).toEqual({
        oldHunk: {startLine: 5, endLine: 5},
        newHunk: {startLine: 5, endLine: 5}
      })
    })

    it('preserves URL schemes and // inside strings during comment stripping', () => {
      const patch = [
        '@@ -1,3 +1,3 @@',
        '+const a = "file:///tmp/test"; // trailing note',
        '+const b = "a//b";',
        '+const c = `https://example.com/api`;'
      ].join('\n')
      const cleaned = cleanAndCondenseHunk(patch)
      expect(cleaned).toContain('"file:///tmp/test"')
      expect(cleaned).toContain('"a//b"')
      expect(cleaned).toContain('`https://example.com/api`')
      expect(cleaned).not.toContain('trailing note')
    })

    it('omits comment-only added lines without shifting subsequent line numbers', () => {
      const patch = [
        '@@ -1,0 +1,4 @@',
        '+const a = 1',
        '+// standalone comment',
        '+   ',
        '+const b = 2'
      ].join('\n')
      const cleaned = cleanAndCondenseHunk(patch)
      expect(cleaned).toBe('+1: const a = 1\n+4: const b = 2')
    })

    it('collapses multi-line imports including middle specifier lines', () => {
      const patch = [
        '@@ -1,8 +1,8 @@',
        '+import {',
        '+  alpha,',
        '+  beta,',
        '+  gamma,',
        '+  delta,',
        '+  epsilon',
        "+} from './utils'",
        '+const x = alpha()'
      ].join('\n')
      const cleaned = cleanAndCondenseHunk(patch)
      expect(cleaned).toContain('collapsed for review')
      expect(cleaned).toContain('const x = alpha()')
    })

    it('normalizes CRLF and ignores +++/--- in isSmallNonLogicHunk', () => {
      const patch = '--- a/doc.md\r\n+++ b/doc.md\r\n@@ -1,2 +1,2 @@\r\n-hello\r\n+world'
      expect(isSmallNonLogicHunk(patch)).toBe(true)
    })
  })

  describe('generated-filter anchored globs', () => {
    it('does NOT skip real source files whose names contain .map, .log, or .min.js', () => {
      expect(isGeneratedFile('src/user.mapper.ts')).toBe(false)
      expect(isGeneratedFile('src/auth.login.ts')).toBe(false)
      expect(isGeneratedFile('src/config.map.ts')).toBe(false)
      expect(isGeneratedFile('src/app.min.json.ts')).toBe(false)
    })

    it('still skips actual generated files', () => {
      expect(isGeneratedFile('dist/bundle.js.map')).toBe(true)
      expect(isGeneratedFile('assets/app.min.js')).toBe(true)
      expect(isGeneratedFile('logs/error.log')).toBe(true)
      expect(isGeneratedFile('package-lock.json')).toBe(true)
    })
  })

  describe('review cache helpers', () => {
    it('uses SHA-256 hex digest for hashString', () => {
      expect(hashString('abc')).toMatch(/^[0-9a-f]{16}$/)
      expect(hashString('abc')).toBe(hashString('abc'))
      expect(hashString('abc')).not.toBe(hashString('abd'))
    })

    it('shouldSkipDiff skips comments/whitespace without skipping *ptr or list items', () => {
      expect(shouldSkipDiff('+ // only comment\n- // old comment')).toBe(true)
      expect(shouldSkipDiff('+ # python comment')).toBe(true)
      expect(shouldSkipDiff('+ /* block\n+ * body\n+ */')).toBe(true)
      expect(shouldSkipDiff('+ *ptr = 0;')).toBe(false)
      expect(shouldSkipDiff('+ * item one')).toBe(false)
      expect(shouldSkipDiff('+ #!/usr/bin/env node')).toBe(false)
    })
  })

  describe('diff-utils parseHunks', () => {
    it('ignores +++/--- headers and normalizes CRLF', () => {
      const patch = '@@ -1,2 +1,2 @@\r\n+++ b/a.ts\r\n--- a/a.ts\r\n-old()\r\n+new()'
      const hunks = parseHunks(patch)
      expect(hunks).toHaveLength(1)
      expect(hunks[0].addedLines).toEqual([1])
      expect(hunks[0].removedLines).toEqual([1])
    })
  })

  describe('cross-file-context', () => {
    it('prioritizes hunk-referenced symbols and keeps functions intact', () => {
      const siblingA = {
        filename: 'src/big-helper.ts',
        content: `export function unrelatedHelper() {\n  return ${'"x"'.repeat(100)};\n}\n`
      }
      const siblingB = {
        filename: 'src/pricing.ts',
        content: 'export function computeTotal(price: number) {\n  return Math.max(0, price);\n}\n'
      }
      const ctx = buildRelatedContext(
        'src/checkout.ts',
        'import {unrelatedHelper} from "./big-helper"\nimport {computeTotal} from "./pricing"\nunrelatedHelper()',
        [[10, 12, '+const total = computeTotal(amount)']],
        [siblingA, siblingB]
      )
      expect(ctx.indexOf('src/pricing.ts')).toBeLessThan(ctx.indexOf('src/big-helper.ts'))
      expect(ctx).toContain('return Math.max(0, price);')
    })
  })

  describe('generateMasterAIPrompt', () => {
    it('caps huge PR issue lists cleanly', () => {
      const comments = Array.from({length: 80}, (_, i) => ({
        path: `src/file${i}.ts`,
        cleanTitle: `Issue ${i}`,
        severity: 'major'
      }))
      const prompt = generateMasterAIPrompt(comments)
      expect(prompt).toContain('and 40 more file(s)')
      expect(prompt).toContain('and 30 more issue(s)')
    })
  })

  describe('verifier large diff windowing', () => {
    it('shows lines past char 12,000 to the critic model instead of slicing them off', async () => {
      const lines = ['@@ -1,500 +1,500 @@']
      for (let i = 1; i <= 500; i++) {
        lines.push(`+${i}: const pad${i} = "${'z'.repeat(35)}";`)
      }
      lines[480] = '+480: eval(userControlledInput);'
      const hugeAnnotated = lines.join('\n')

      let capturedPrompt = ''
      const fakeClient = {
        chat: async (prompt: string): Promise<[string, any]> => {
          capturedPrompt = prompt
          return [JSON.stringify({decisions: [{index: 0, keep: true}]}), {}]
        }
      }

      const result = await verifyIssues(
        [
          {
            severity: 'critical',
            type: 'security',
            title: 'Code injection via eval',
            description: 'eval called on user input',
            impact: 'RCE',
            confidence: 0.9,
            startLine: 480,
            endLine: 480
          }
        ],
        hugeAnnotated,
        '',
        'src/app.ts',
        fakeClient,
        true
      )

      expect(capturedPrompt).toContain('480: eval(userControlledInput);')
      expect(result.kept).toHaveLength(1)
    })
  })

  describe('commenter large PR safety', () => {
    it('splits oversized issue comments below GitHub 65,536-char limit', async () => {
      const created: string[] = []
      const fakeOctokit = {
        issues: {
          createComment: async (args: any) => {
            created.push(args.body)
            return {data: {id: created.length, body: args.body}}
          }
        }
      }

      const commenter = new Commenter()
      const huge = Array.from(
        {length: 1200},
        (_, i) => `Paragraph ${i}: ${'x'.repeat(60)}`
      ).join('\n\n')
      await als.run({octokit: fakeOctokit, repo: {owner: 'o', repo: 'r'}} as any, async () => {
        await commenter.create(huge, 42)
      })
      expect(created.length).toBeGreaterThan(1)
      for (const body of created) {
        expect(body.length).toBeLessThanOrEqual(65536)
      }
      expect(created[0]).toContain('(Part 1/')
    })

    it('returns collected commit IDs instead of throwing when review history exceeds 20 pages', async () => {
      const fakeOctokit = {
        pulls: {
          listReviews: async () => ({
            data: Array.from({length: 100}, () => ({
              user: {type: 'Bot', login: 'prix-ai-automation[bot]'},
              state: 'COMMENTED',
              commit_id: 'abc123',
              body: `${COMMIT_ID_START_TAG}abc123${COMMIT_ID_END_TAG}`
            }))
          })
        }
      }

      const commenter = new Commenter()
      const ids = await als.run(
        {octokit: fakeOctokit, repo: {owner: 'o', repo: 'r'}} as any,
        async () => commenter.priorReviews(7)
      )
      expect(ids.length).toBe(2000)
    })

    it('batches more than 30 inline comments into multiple reviews', async () => {
      const reviewCalls: number[] = []
      const submitted: string[] = []
      let reviewId = 100
      const fakeOctokit = {
        pulls: {
          listReviews: async () => ({data: []}),
          createReview: async (args: any) => {
            reviewCalls.push((args.comments || []).length)
            return {data: {id: ++reviewId}}
          },
          submitReview: async (args: any) => {
            submitted.push(args.body)
            return {data: {}}
          }
        }
      }

      const commenter = new Commenter()
      for (let i = 1; i <= 35; i++) {
        await commenter.bufferReviewComment(
          `src/file${i}.ts`,
          i,
          i,
          `Issue ${i}`,
          true,
          undefined,
          'strong',
          'const a = 1',
          undefined,
          {severity: 'critical', type: 'security', title: `Title ${i}`, description: `Desc ${i}`}
        )
      }

      await als.run(
        {octokit: fakeOctokit, repo: {owner: 'o', repo: 'r'}} as any,
        async () => commenter.submitReview(99, 'sha999', 'Summary')
      )

      expect(reviewCalls).toEqual([30, 5])
      expect(submitted).toHaveLength(2)
      expect(submitted[1]).toContain('Continuation of review findings')
    })
  })

  describe('patch-parser, generated-filter, and cache coverage', () => {
    it('covers parsePatch, validateLineRange, and multi-line comments in cleanAndCondenseHunk', () => {
      const patch = '@@ -1,4 +1,4 @@\n-oldLine\n+newLine\n ctx1\n ctx2'
      const parsed = parsePatch(patch)
      expect(parsed).not.toBeNull()
      expect(parsed!.oldHunk).toContain('oldLine')
      expect(parsed!.newHunk).toContain('1: newLine')
      expect(validateLineRange(2, 4, [[1, 5, patch]])).toBe(true)
      expect(validateLineRange(10, 12, [[1, 5, patch]])).toBe(false)

      const block = '@@ -1,3 +1,3 @@\n+/* start comment\n+ middle\n+ end */ const ok = 1'
      expect(cleanAndCondenseHunk(block)).toContain('const ok = 1')

      const removalOnly = '@@ -1,2 +1,1 @@\n-removed\n ctx'
      expect(parsePatch(removalOnly)?.oldHunk).toContain('removed')
    })

    it('covers generated-filter helpers and metrics', () => {
      resetFilterMetrics()
      expect(getFilePriority('src/app.ts')).toBe('high')
      expect(getFilePriority('config.yaml')).toBe('medium')
      expect(getFilePriority('README.md')).toBe('low')
      expect(getFilePriority('Makefile')).toBe('medium')
      expect(isDiffTooLarge('x'.repeat(5000))).toBe(true)
      expect(isTotalDiffTooLarge(20000)).toBe(true)
      expect(generateIgnoredFileNotice('package-lock.json')).toContain('dependency file')
      expect(generateIgnoredFileNotice('node_modules/a/index.js')).toContain('dependency directory')
      expect(generateIgnoredFileNotice('dist/app.js')).toContain('Build artifact')
      expect(generateIgnoredFileNotice('foo.min.js')).toContain('Generated file')
      logIgnoredFile('dist/app.js', 500)
      expect(filterMetrics.totalCharsSkipped).toBe(500)
      logTokenSavings()
      resetFilterMetrics()
      expect(filterMetrics.ignoredFiles).toHaveLength(0)
    })

    it('covers review cache get/set/failed-fix/evict and comment edge cases', () => {
      clearFailedFixCache()
      setCachedResponse('k1', 'resp1')
      expect(getCachedResponse('k1')).toBe('resp1')
      setCachedValidation('v1', true)
      expect(getCachedValidation('v1')).toEqual({valid: true, error: undefined})
      markFailedFix('fix1')
      expect(hasFailedFix('fix1')).toBe(true)
      evictExpiredCache()
      expect(hasFailedFix('fix1')).toBe(true)
      clearFailedFixCache()
      expect(hasFailedFix('fix1')).toBe(false)
      expect(shouldSkipDiff('+ /* end */ const real = 1')).toBe(false)
      expect(shouldSkipDiff('+ /* multi\n+ */ const real = 2')).toBe(false)
    })
  })

  describe('commenter formatting helpers', () => {
    it('formats prompts, confidence, labels, diffs, and impacts cleanly', () => {
      expect(extractFunctionName('function handleAuth(req) {}', 'auth issue')).toBe('handleAuth')
      expect(extractFunctionName('issue inside `calc`', '')).toBe('calc')
      expect(extractFunctionName('missing check', 'function helper() {}')).toBe('helper')
      expect(extractCodeContext('mutates user object directly', 'x').pattern).toBe('mutation')
      expect(extractCodeContext('cannot read property of undefined', 'x').pattern).toBe('null-safety')
      expect(extractCodeContext('missing await in async fn', 'x').pattern).toBe('async')

      const prompt = generateEliteAIPrompt(
        'src/auth.ts',
        'login',
        {pattern: 'async'},
        'async'
      )
      expect(prompt).toContain('fix async/await handling')
      // Decoupled confidence: proof certainty drives label, not severity
      expect(mapConfidence('critical')).toBe('Medium')
      expect(mapConfidence('minor', undefined, undefined, 0.92)).toBe('High')
      expect(mapConfidence('minor', undefined, undefined, undefined, true)).toBe('High')
      expect(mapConfidence('major', true)).toBe('High')
      expect(mapConfidence('major', false)).toBe('Low')
      expect(mapConfidence('minor', false, 'strong')).toBe('High')
      expect(mapConfidence('info', undefined, undefined, 0.3)).toBe('Low')
      expect(formatValidationCompact(true, 'fix', 'strong')).toContain('verified')
      expect(formatValidationCompact(false, 'fix', 'partial')).toContain('review suggested')
      expect(formatValidationCompact(undefined, undefined)).toContain('Not available')
      expect(getIssueTypeLabel('security', 'critical')).toBe('Security issue')
      expect(getIssueTypeLabel('bug', 'major')).toBe('Bug')
      expect(getIssueTypeLabel('other', 'info')).toBe('Suggestion')
      expect(generateMinimalDiff('const a = 1', 'const a = 2')).toContain('+ const a = 2')
      expect(generateMinimalDiff('same', 'same')).toContain('+ same')
      expect(generateCleanImpact('security', 'critical', {})).toContain('Vulnerability')
    })
  })

  describe('verifier multi-window coverage', () => {
    it('builds per-candidate windows when findings span > 250 lines in a huge diff', async () => {
      const lines = ['@@ -1,600 +1,600 @@']
      for (let i = 1; i <= 600; i++) {
        lines.push(`+${i}: const row${i} = "${'w'.repeat(30)}";`)
      }
      lines[50] = '+50: const secret = "hardcoded";'
      lines[550] = '+550: eval(req.body.code);'
      const huge = lines.join('\n')

      let prompt = ''
      const fakeClient = {
        chat: async (p: string): Promise<[string, any]> => {
          prompt = p
          return [JSON.stringify({decisions: [{index: 0, keep: true}, {index: 1, keep: true}]}), {}]
        }
      }

      const res = await verifyIssues(
        [
          {severity: 'critical', type: 'security', title: 'Secret', description: 'Hardcoded', impact: 'Leak', confidence: 0.9, startLine: 50, endLine: 50},
          {severity: 'critical', type: 'security', title: 'Eval', description: 'RCE', impact: 'RCE', confidence: 0.9, startLine: 550, endLine: 550}
        ],
        huge,
        '',
        'src/server.ts',
        fakeClient,
        true
      )
      expect(prompt).toContain('50: const secret')
      expect(prompt).toContain('550: eval(req.body.code)')
      expect(res.kept).toHaveLength(2)
    })
  })

  describe('env-driven review tier limits', () => {
    const savedEnv: Record<string, string | undefined> = {}
    const keys = [
      'PRIX_FREE_MAX_LINES',
      'PRIX_FREE_MAX_FILES',
      'PRIX_FREE_HUNK_MAX_CHARS',
      'PRIX_FREE_MAX_BATCH_TOKENS',
      'PRIX_FREE_MAX_BATCHES',
      'PRIX_FREE_MAX_BATCHES_PER_FILE',
      'PRIX_FREE_CONCURRENCY',
      'PRIX_STARTER_MAX_LINES',
      'PRIX_PRO_SOFT_MAX_LINES',
      'PRIX_HARD_MAX_LINES',
      'PRIX_PAID_HUNK_MAX_CHARS',
      'PRIX_PAID_MAX_BATCH_TOKENS'
    ]

    beforeEach(() => {
      for (const k of keys) {
        savedEnv[k] = process.env[k]
        delete process.env[k]
      }
    })

    afterEach(() => {
      for (const k of keys) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
    })

    it('returns conservative Free defaults and full Paid defaults', () => {
      const {getReviewTierLimits} = require('./limits')
      const free = getReviewTierLimits('free')
      expect(free).toMatchObject({
        isFreeTier: true,
        maxLinesFree: 1000,
        maxFiles: 12,
        hunkMaxChars: 7500,
        maxBatchTokens: 8000,
        maxBatches: 6,
        maxBatchesPerFile: 2,
        concurrency: 2
      })
      const pro = getReviewTierLimits('pro')
      expect(pro).toMatchObject({
        isFreeTier: false,
        maxLinesStarter: 30000,
        maxLinesProSoft: 50000,
        maxLinesHardCap: 60000,
        maxFiles: 0,
        hunkMaxChars: 24000,
        maxBatchTokens: 40000,
        maxBatches: 0,
        maxBatchesPerFile: 0,
        concurrency: 0
      })
    })

    it('honors env overrides and ignores invalid values', () => {
      const {getReviewTierLimits} = require('./limits')
      process.env.PRIX_FREE_MAX_LINES = '1500'
      process.env.PRIX_FREE_MAX_FILES = '10'
      process.env.PRIX_FREE_HUNK_MAX_CHARS = 'invalid'
      process.env.PRIX_FREE_MAX_BATCH_TOKENS = '6000'
      process.env.PRIX_FREE_MAX_BATCHES = '4'
      process.env.PRIX_FREE_CONCURRENCY = '1'
      process.env.PRIX_PAID_HUNK_MAX_CHARS = '20000'

      const free = getReviewTierLimits('free')
      expect(free.maxLinesFree).toBe(1500)
      expect(free.maxFiles).toBe(10)
      expect(free.hunkMaxChars).toBe(7500)
      expect(free.maxBatchTokens).toBe(6000)
      expect(free.maxBatches).toBe(4)
      expect(free.concurrency).toBe(1)

      const pro = getReviewTierLimits('pro')
      expect(pro.hunkMaxChars).toBe(20000)
    })
  })

  describe('universal multi-language import collapsing & indexer language support', () => {
    it('does NOT swallow Go code after import (...) block', () => {
      const goPatch = [
        '@@ -0,0 +1,11 @@',
        '+package api',
        '+import (',
        '+\t"database/sql"',
        '+\t"fmt"',
        '+\t"net/http"',
        '+)',
        '+func GetOrder(db *sql.DB, w http.ResponseWriter, r *http.Request) {',
        '+\tid := r.URL.Query().Get("id")',
        '+\tq := fmt.Sprintf("SELECT id FROM orders WHERE id = \'%s\'", id)',
        '+\tdb.Query(q)',
        '+}'
      ].join('\n')
      const cleaned = cleanAndCondenseHunk(goPatch)!
      expect(cleaned).toContain('func GetOrder')
      expect(cleaned).toContain('fmt.Sprintf')
      expect(cleaned).toContain('db.Query(q)')
    })

    it('collapses large Go import (...) blocks while preserving code below', () => {
      const goPatch = [
        '@@ -0,0 +1,12 @@',
        '+package api',
        '+import (',
        '+\t"context"',
        '+\t"database/sql"',
        '+\t"encoding/json"',
        '+\t"fmt"',
        '+\t"net/http"',
        '+\t"strings"',
        '+)',
        '+func Ping(w http.ResponseWriter) {',
        '+\tw.WriteHeader(200)',
        '+}'
      ].join('\n')
      const cleaned = cleanAndCondenseHunk(goPatch)!
      expect(cleaned).toContain('collapsed for review')
      expect(cleaned).toContain('func Ping')
      expect(cleaned).toContain('w.WriteHeader(200)')
    })

    it('does NOT swallow Python code after import statements or multiline from-import', () => {
      const pyPatch = [
        '@@ -0,0 +1,12 @@',
        '+import subprocess',
        '+import yaml',
        '+import os',
        '+from pathlib import (',
        '+    Path,',
        '+    PurePath,',
        '+)',
        '+def run_csv_export(tenant_id, name):',
        '+    cmd = f"tar -czf /tmp/{tenant_id}.tar.gz {name}"',
        '+    subprocess.Popen(cmd, shell=True)',
        '+    return yaml.load(open(name))',
        '+    return os.path.join("/tmp", name)'
      ].join('\n')
      const cleaned = cleanAndCondenseHunk(pyPatch)!
      expect(cleaned).toContain('def run_csv_export')
      expect(cleaned).toContain('subprocess.Popen')
      expect(cleaned).toContain('yaml.load')
    })

    it('does NOT swallow Rust, Java, C#, or C++ code after imports', () => {
      const rs = cleanAndCondenseHunk('@@ -0,0 +1,4 @@\n+use std::env;\n+pub fn get_key() -> String {\n+    env::var("KEY").unwrap()\n+}')!
      expect(rs).toContain('pub fn get_key')

      const java = cleanAndCondenseHunk('@@ -0,0 +1,4 @@\n+import java.util.*;\n+class OrderSvc {\n+    String id = "1";\n+}')!
      expect(java).toContain('class OrderSvc')

      const cs = cleanAndCondenseHunk('@@ -0,0 +1,4 @@\n+using System.IO;\n+class Reader {\n+    void Run() {}\n+}')!
      expect(cs).toContain('class Reader')

      const cpp = cleanAndCondenseHunk('@@ -0,0 +1,4 @@\n+#include <stdio.h>\n+int main() {\n+    return 0;\n+}')!
      expect(cpp).toContain('int main()')
    })

    it('does NOT treat dynamic import() calls as collapsible import blocks', () => {
      const dyn = cleanAndCondenseHunk('@@ -0,0 +1,4 @@\n+const mod = import("./lazy");\n+export async function load() {\n+  return (await mod).default();\n+}')!
      expect(dyn).toContain('import("./lazy")')
      expect(dyn).toContain('export async function load()')
    })

    it('bails out safely on unclosed import ( if a declaration appears', () => {
      const broken = cleanAndCondenseHunk('@@ -0,0 +1,5 @@\n+import (\n+  "fmt"\n+func RealCode() {\n+  fmt.Println("hi")\n+}')!
      expect(broken).toContain('func RealCode()')
      expect(broken).toContain('fmt.Println')
    })

    it('detects languages and extracts Go/Rust/Java metadata in indexer', () => {
      const {detectLanguage, isTestFile, extractFileMetadata} = require('./intelligence/indexer')
      expect(detectLanguage('cmd/api/handler.go')).toBe('go')
      expect(detectLanguage('src/crypto/token.rs')).toBe('rust')
      expect(detectLanguage('App.java')).toBe('java')
      expect(detectLanguage('Main.kt')).toBe('kotlin')
      expect(detectLanguage('Program.cs')).toBe('csharp')
      expect(detectLanguage('engine.cpp')).toBe('cpp')
      expect(detectLanguage('main.c')).toBe('c')
      expect(detectLanguage('app.rb')).toBe('ruby')
      expect(detectLanguage('index.php')).toBe('php')
      expect(detectLanguage('App.swift')).toBe('swift')
      expect(detectLanguage('main.dart')).toBe('dart')
      expect(detectLanguage('schema.prisma')).toBe('prisma')
      expect(detectLanguage('api.graphql')).toBe('graphql')
      expect(detectLanguage('deploy.sh')).toBe('shell')
      expect(detectLanguage('go.mod')).toBe('gomod')
      expect(isTestFile('cmd/api/handler_test.go')).toBe(true)
      expect(isTestFile('src/OrderTest.java')).toBe(true)

      const goMeta = extractFileMetadata(
        'cmd/api/handler.go',
        '1'.repeat(40),
        'package api\nimport (\n\t"database/sql"\n\t"fmt"\n)\nfunc GetOrder(db *sql.DB) {\n\thttp.HandleFunc("/orders", nil)\n\tdb.Query("SELECT id FROM orders")\n}',
        140
      )
      expect(goMeta.language).toBe('go')
      expect(goMeta.exports).toContain('GetOrder')
      expect(goMeta.imports).toContain('database/sql')
      expect(goMeta.routes.some((r: any) => r.path === '/orders')).toBe(true)
      expect(goMeta.dbRefs.some((d: any) => d.table === 'orders')).toBe(true)

      const rsMeta = extractFileMetadata(
        'src/lib.rs',
        '2'.repeat(40),
        'use axum::Router;\npub fn parse_token(s: &str) -> u64 { 1 }\npub struct Token {}',
        72
      )
      expect(rsMeta.language).toBe('rust')
      expect(rsMeta.exports).toContain('parse_token')
      expect(rsMeta.exports).toContain('Token')
      expect(rsMeta.dependencies).toContain('axum')
    })
  })
})
