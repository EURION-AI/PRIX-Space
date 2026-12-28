import {getLanguageProfile} from './language-profiles'
import {cleanAndCondenseHunk} from './review/patch-parser'
import {
  smartTruncateCode,
  splitOversizedHunk,
  truncateOversizedLines
} from './boundary-utils'
import {buildRelatedContext, createCrossFileIndex} from './cross-file-context'
import {extractFileMetadata} from './intelligence/indexer'
import {shouldSkipDiff} from './review/cache-and-routing'

describe('hybrid language profiles & P0/P1 regressions', () => {
  it('maps 60+ extensions and special basenames to syntax-family profiles with safe universal fallback', () => {
    expect(getLanguageProfile('src/app.tsx').id).toBe('js_ts')
    expect(getLanguageProfile('styles/main.css').id).toBe('css_only')
    expect(getLanguageProfile('cmd/server.go').id).toBe('c_like')
    expect(getLanguageProfile('src/main.zig').id).toBe('c_like')
    expect(getLanguageProfile('src/lib.rs').id).toBe('rust_like')
    expect(getLanguageProfile('etl/run.py').id).toBe('hash')
    expect(getLanguageProfile('lib/worker.ex').id).toBe('hash')
    expect(getLanguageProfile('infra/main.tf').id).toBe('hash')
    expect(getLanguageProfile('scripts/deploy.sh').id).toBe('hash')
    expect(getLanguageProfile('Dockerfile').id).toBe('hash')
    expect(getLanguageProfile('Dockerfile.prod').id).toBe('hash')
    expect(getLanguageProfile('Makefile').id).toBe('hash')
    expect(getLanguageProfile('migrations/001.sql').id).toBe('sql')
    expect(getLanguageProfile('src/Page.svelte').id).toBe('markup')
    expect(getLanguageProfile('src/core.clj').id).toBe('lisp')
    expect(getLanguageProfile('scripts/init.lua').id).toBe('dash')
    expect(getLanguageProfile('weird/file.customdsl').id).toBe('universal')
    expect(getLanguageProfile('weird/file.customdsl').safeToStripComments).toBe(false)
  })

  it('does not swallow Go code after multi-line raw backtick string containing /*', () => {
    const patch = [
      '@@ -0,0 +1,11 @@',
      '+package workers',
      '+const raw = `',
      '+import (',
      '+  "fake/pkg"',
      '+)',
      '+func Fake() { /* unclosed comment trap',
      '+  url := "https://example.com/a/b"',
      '+}`',
      '+func RealFunc() {',
      '+  return',
      '+}'
    ].join('\n')
    const out = cleanAndCondenseHunk(patch, 'cmd/workers/batch.go')!
    expect(out).toContain('func RealFunc()')
    expect(out).toContain('unclosed comment trap')
  })

  it('preserves JS/TS regex literals and multi-line template contents', () => {
    const regexPatch = [
      '@@ -1,0 +1,4 @@',
      '+const re1 = /foo\\/\\*bar/g;',
      '+const re2 = /https?:\\/\\//i;',
      "+const re3 = /a'b/g; // strip me",
      '+export const ok = 1;'
    ].join('\n')
    const regexOut = cleanAndCondenseHunk(regexPatch, 'src/re.ts')!
    expect(regexOut).toContain('/https?:\\/\\//i;')
    expect(regexOut).not.toContain('strip me')

    const tplPatch = [
      '@@ -1,0 +1,6 @@',
      '+const q = `SELECT *',
      '+FROM users /* keep me',
      '+still inside template */',
      '+WHERE id = 1`',
      '+const after = 1 // strip me',
      '+export function keep() { return after }'
    ].join('\n')
    const tplOut = cleanAndCondenseHunk(tplPatch, 'src/q.ts')!
    expect(tplOut).toContain('FROM users /* keep me')
    expect(tplOut).toContain('still inside template */')
    expect(tplOut).not.toContain('strip me')
    expect(tplOut).toContain('export function keep()')
  })

  it('handles SQL -- comments, escaped single quotes, and $$ blocks without swallowing DDL', () => {
    const sqlPatch = [
      '@@ -1,0 +1,7 @@',
      '+-- SQL comment with /* trap',
      "+INSERT INTO notes VALUES ('it''s fine'); -- trailing",
      '+CREATE FUNCTION f() RETURNS void AS $$',
      '+BEGIN',
      "+  RAISE NOTICE '/* inside dollar quote */';",
      '+END; $$;',
      '+CREATE TABLE t (id INT);'
    ].join('\n')
    const out = cleanAndCondenseHunk(sqlPatch, 'migrations/001.sql')!
    expect(out).toContain("INSERT INTO notes VALUES ('it''s fine');")
    expect(out).not.toContain('trailing')
    expect(out).toContain('CREATE TABLE t (id INT);')
    expect(out).toContain('/* inside dollar quote */')
  })

  it('handles Rust lifetimes, nested block comments, and raw hash strings', () => {
    const rsPatch = [
      '@@ -1,0 +1,8 @@',
      '+/* outer /* nested */ still in outer! */',
      '+pub const MSG: &\'static str = "hello"; // strip me',
      '+pub const RAW: &\'static str = r#"',
      '+  let fake = "/* keep */";',
      '+"#;',
      '+pub fn after_all<\'a>(s: &\'a str) -> &\'a str { // strip me too',
      '+  s',
      '+}'
    ].join('\n')
    const out = cleanAndCondenseHunk(rsPatch, 'src/lib.rs')!
    expect(out).not.toContain('still in outer')
    expect(out).not.toContain('strip me')
    expect(out).toContain('/* keep */')
    expect(out).toContain('pub fn after_all')
  })

  it('strips Python # comments while keeping triple-quoted docstrings & code intact', () => {
    const pyPatch = [
      '@@ -1,0 +1,7 @@',
      '+def alpha(x):',
      '+    """Docstring with /* fake */"""',
      '+    # pure comment',
      '+    url = "https://example.com/a" # inline comment',
      '+    return x + 1',
      '+def beta(y):',
      '+    return y * 2'
    ].join('\n')
    const out = cleanAndCondenseHunk(pyPatch, 'services/job.py')!
    expect(out).not.toContain('# pure comment')
    expect(out).not.toContain('# inline comment')
    expect(out).toContain('https://example.com/a')
    expect(out).toContain('def beta(y):')
  })

  it('leaves unknown language extensions untouched (universal safe mode)', () => {
    const patch = [
      '@@ -1,0 +1,4 @@',
      '+/* might not be a comment',
      '+rule foo { value = "hello" } // keep verbatim',
      '+rule bar { value = 42 }',
      '+rule baz { ok = true }'
    ].join('\n')
    const out = cleanAndCondenseHunk(patch, 'configs/policy.customdsl')!
    expect(out).toContain('rule foo')
    expect(out).toContain('rule bar')
    expect(out).toContain('rule baz')
    expect(out).toContain('keep verbatim')
  })

  it('triggers anti-swallow fallback on truncated diff with unclosed block comment', () => {
    const lines = [
      '@@ -1,0 +1,8 @@',
      '+/* unclosed block comment at top of truncated hunk',
      '+export function fn1() { return 1 }',
      '+export function fn2() { return 2 }',
      '+export function fn3() { return 3 }',
      '+export function fn4() { return 4 }',
      '+export function fn5() { return 5 }',
      '+export function fn6() { return 6 }',
      '+export function fn7() { return 7 }'
    ]
    const out = cleanAndCondenseHunk(lines.join('\n'), 'src/trunc.ts')!
    expect(out).toContain('export function fn7()')
  })

  it('clamps smartTruncateCode strictly for tiny budgets and caps oversized single lines', () => {
    expect(smartTruncateCode('a'.repeat(500), 15).length).toBeLessThanOrEqual(15)
    expect(smartTruncateCode('a'.repeat(500), 40).length).toBeLessThanOrEqual(40)
    const huge = 'const BIG = "' + 'x'.repeat(15000) + '";'
    const capped = truncateOversizedLines(huge, 4000)
    expect(capped.length).toBeLessThanOrEqual(4000)
    expect(capped).toContain('[line truncated]')
  })

  it('supports universal indentation fallback in splitOversizedHunk for unseen languages', () => {
    const lines = ['@@ -1,0 +1,40 @@']
    for (let i = 0; i < 8; i++) {
      lines.push(`+defblock step_${i}`)
      lines.push(`+  payload = "${'p'.repeat(120)}"`)
      lines.push(`+  emit(payload)`)
      lines.push(`+endblock`)
      lines.push(`+`)
    }
    const chunks = splitOversizedHunk(lines.join('\n'), 600, 'rules/main.customdsl')
    expect(chunks.length).toBeGreaterThan(1)
  })

  it('extracts Go/Rust/Java cross-file snippets via pre-indexed cache', () => {
    const siblings = [
      {filename: 'cmd/api/svc.go', content: 'package api\nfunc ProcessShard(id int) int {\n\treturn id * 2\n}\n'},
      {filename: 'src/lib.rs', content: 'pub fn verify_tok(s: &str) -> bool {\n    !s.is_empty()\n}\n'},
      {filename: 'src/Svc.java', content: 'public class Svc {\n  public int compute(int x) {\n    return x + 1;\n  }\n}\n'}
    ]
    const idx = createCrossFileIndex(siblings)
    const goCtx = buildRelatedContext('cmd/api/main.go', 'ProcessShard(1)', [[1, 1, '+ProcessShard(1)']], [], 4000, idx)
    const rsCtx = buildRelatedContext('src/main.rs', 'verify_tok("a")', [[1, 1, '+verify_tok("a")']], [], 4000, idx)
    const javaCtx = buildRelatedContext('src/Main.java', 'compute(5)', [[1, 1, '+compute(5)']], [], 4000, idx)
    expect(goCtx).toContain('func ProcessShard')
    expect(rsCtx).toContain('pub fn verify_tok')
    expect(javaCtx).toContain('public int compute')
  })

  it('indexes Java methods, Rust multi-line use, and Python multi-line from-import', () => {
    const javaMeta = extractFileMetadata('src/OrderSvc.java', '1'.repeat(40), 'public class OrderSvc {\n  public int calc(int a) { return a; }\n  private void log() {}\n}')
    expect(javaMeta.symbols.map(s => s.name)).toEqual(expect.arrayContaining(['OrderSvc', 'calc', 'log']))

    const rsMeta = extractFileMetadata('src/lib.rs', '2'.repeat(40), 'use std::collections::{\n    HashMap,\n    BTreeSet,\n};\npub fn run() {}')
    expect(rsMeta.imports.length).toBeGreaterThanOrEqual(2)

    const pyMeta = extractFileMetadata('etl/job.py', '3'.repeat(40), 'from typing import (\n    Dict,\n    List,\n)\ndef run(): pass')
    expect(pyMeta.imports.length).toBeGreaterThanOrEqual(2)
  })

  it('handles V3 syntax traps: C++ raw strings, C# verbatim strings, Kotlin/Swift nested comments, PHP heredoc/#, Nim #[ ]#, and MATLAB .m', () => {
    const cpp = cleanAndCondenseHunk('@@ -1,0 +1,4 @@\n+const char* s = R"delim(\n+/* unclosed\n+)delim";\n+int realFunc() { return 1; }', 'a.cpp')!
    expect(cpp).toContain('int realFunc()')

    const cs = cleanAndCondenseHunk('@@ -1,0 +1,3 @@\n+string s = @"/* unclosed\n+still string";\n+public int RealMethod() { return 1; }', 'a.cs')!
    expect(cs).toContain('public int RealMethod()')

    const kt = cleanAndCondenseHunk('@@ -1,0 +1,2 @@\n+/* outer /* nested */ still outer */\n+fun realKt() = 1', 'a.kt')!
    expect(kt).not.toContain('still outer')
    expect(kt).toContain('fun realKt() = 1')

    const swift = cleanAndCondenseHunk('@@ -1,0 +1,2 @@\n+/* outer /* nested */ still outer */\n+func realSwift() -> Int { return 1 }', 'a.swift')!
    expect(swift).not.toContain('still outer')
    expect(swift).toContain('func realSwift()')

    const php = cleanAndCondenseHunk('@@ -1,0 +1,6 @@\n+$s = <<<SQL\n+/* unclosed\n+SQL;\n+# pure php hash comment\n+#[Route("/api")]\n+function realPhp() { return 1; }', 'a.php')!
    expect(php).not.toContain('pure php hash comment')
    expect(php).toContain('#[Route("/api")]')
    expect(php).toContain('function realPhp()')

    const nim = cleanAndCondenseHunk('@@ -1,0 +1,4 @@\n+#[\n+fake code inside nim block comment\n+]#\n+proc realNim(): int = 1', 'a.nim')!
    expect(nim).not.toContain('fake code')
    expect(nim).toContain('proc realNim()')

    const mat = cleanAndCondenseHunk("@@ -1,0 +1,4 @@\n+% /* unclosed matlab comment\n+function y = realMat(A)\n+  y = A' * A;\n+end", 'solver.m')!
    expect(mat).toContain('function y = realMat(A)')
    expect(mat).toContain("y = A' * A;")
  })

  it('skips multi-line block comment diffs and non-JS comment-only diffs in shouldSkipDiff', () => {
    expect(shouldSkipDiff('@@ -1,0 +1,3 @@\n+// comment 1\n+/* block\n+comment */\n', 'a.ts')).toBe(true)
    expect(shouldSkipDiff('@@ -1,0 +1,2 @@\n+# py comment\n+# another\n', 'a.py')).toBe(true)
    expect(shouldSkipDiff('@@ -1,0 +1,2 @@\n+-- sql comment\n+-- second\n', 'a.sql')).toBe(true)
    expect(shouldSkipDiff('@@ -1,0 +1,2 @@\n+<!-- html comment -->\n+  \n', 'a.html')).toBe(true)
    expect(shouldSkipDiff('@@ -1,0 +1,2 @@\n+// comment\n+const x = 1\n', 'a.ts')).toBe(false)
  })

  it('extracts C++ and Kotlin declarations in cross-file context index', () => {
    const idx = createCrossFileIndex([
      {filename: 'src/engine.cpp', content: 'inline int processNode_0(int x) {\n  return x + 1;\n}\n'},
      {filename: 'src/Sync.kt', content: 'suspend fun handleItem_0(x: Int): Int {\n  return x + 2\n}\n'}
    ])
    const ctx = buildRelatedContext('src/caller.cpp', 'processNode_0(1); handleItem_0(2);', [[1, 1, '+processNode_0(1); handleItem_0(2);']], [], 4000, idx)
    expect(ctx).toContain('inline int processNode_0')
    expect(ctx).toContain('suspend fun handleItem_0')
  })
})
