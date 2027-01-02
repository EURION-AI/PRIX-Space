/**
 * Autofix Safety Gate & Enforced 100% Finding Ledger
 *
 * Provides:
 *  - Decoupled confidence classification (proof certainty, not severity)
 *  - Breaking/intentional change detection (routes, contracts -> needs_human)
 *  - Class-specific deterministic post-checks (SQLi, SECURITY DEFINER, HMAC)
 *  - Toolchain syntax check + repo test gate
 *  - Enforced ledger invariant: fixed + partial + needs_human + skipped == total
 */

import * as fs from 'fs'
import * as path from 'path'
import {spawnSync} from 'child_process'
import {validatePatchedSyntax} from './api-patch-applicator'

export type FixOutcomeStatus = 'fixed' | 'partial' | 'needs_human' | 'skipped'

export type FixSkipReason =
  | 'syntax_error'
  | 'test_failed'
  | 'failed_validation'
  | 'ambiguous_contract'
  | 'llm_timeout'
  | 'low_confidence'
  | 'duplicate_symbol'
  | 'patch_failed'
  | 'file_not_found'
  | 'generated_file'
  | 'empty_response'
  | 'not_posted_inline'

export interface LedgerEntry {
  id: string
  filename: string
  startLine: number
  endLine: number
  severity: 'critical' | 'major' | 'minor' | 'info'
  confidence: number
  confidenceLabel: 'high' | 'medium' | 'low'
  title: string
  status: FixOutcomeStatus
  reason?: string
  commitSha?: string
  gateNote?: string
  suggestionNote?: string
}

export interface LedgerSummary {
  total: number
  fixed: number
  partial: number
  needsHuman: number
  skipped: number
  invariantOk: boolean
  entries: LedgerEntry[]
}

/**
 * Classify proof certainty independently of severity.
 * Deterministic findings are always 'high', even when severity is 'minor'.
 */
export function classifyConfidenceLevel(
  confidence?: number,
  isDeterministic?: boolean
): 'high' | 'medium' | 'low' {
  if (isDeterministic) return 'high'
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    return 'medium'
  }
  if (confidence >= 0.8) return 'high'
  if (confidence >= 0.55) return 'medium'
  return 'low'
}

/**
 * Detect intentional or breaking API/contract changes where auto-reverting
 * would fight the PR author. Returns a helpful human suggestion instead.
 */
export function detectBreakingOrIntentionalChange(
  title: string,
  description: string
): {needsHuman: boolean; reason?: string; suggestion?: string} {
  const text = `${title}\n${description}`

  const isRouteRename =
    /\b(?:route|endpoint|path)\s+(?:renam(?:e|ed|ing)|chang(?:e|ed|ing)|mov(?:e|ed|ing)|remov(?:e|ed|ing)|break(?:s|ing)?)\b/i.test(
      text
    ) ||
    /(?:GET|POST|PUT|PATCH|DELETE)\s+\/[\w/:.-]+\s*(?:→|->|to)\s*(?:GET|POST|PUT|PATCH|DELETE)?\s*\/[\w/:.-]+/i.test(
      text
    )

  if (isRouteRename) {
    return {
      needsHuman: true,
      reason: 'ambiguous_contract',
      suggestion:
        'Breaking route change — consider keeping a deprecation alias for the previous path instead of reverting the PR.'
    }
  }

  const isBreakingStatusOrShape =
    /\b(?:breaking\s+(?:api|contract|response|schema|signature)|status\s*(?:code)?\s*\d{3}\s*(?:→|->|to)\s*\d{3}|response\s+shape\s+chang(?:e|ed)|public\s+signature\s+chang(?:e|ed))\b/i.test(
      text
    )

  if (isBreakingStatusOrShape) {
    return {
      needsHuman: true,
      reason: 'ambiguous_contract',
      suggestion:
        'Breaking contract decision — coordinate consumers or add a backwards-compatible adapter/versioned field.'
    }
  }

  return {needsHuman: false}
}

/**
 * Detect issues where a local code patch can only safely fix part of the risk
 * and an explicit human follow-up (e.g. lock/schema/migration) is still required.
 */
export function detectPartialFollowupNote(
  title: string,
  description: string,
  originalCode?: string,
  patchedCode?: string
): string | null {
  const text = `${title}\n${description}`

  const isConcurrencyOrToctou =
    /\b(?:distributed\s+lock|advisory\s+lock|row[- ]level\s+lock|for\s+update|mutex\s+on\s+\w+store|lock\s+on\s+\w+|toctou|non[- ]atomic|check[- ]then[- ](?:act|payout|refund|write|insert|update|set|transfer)|duplicate\s+(?:refund|payout|transfer|charge|payment)|idempotenc(?:y|e)(?:\s+key)?)\b/i.test(
      text
    )

  if (isConcurrencyOrToctou) {
    // Only allow 'fixed' when the diff actually introduces an atomic lock,
    // claim, transaction, conditional update, or idempotency guard.
    if (originalCode !== undefined && patchedCode !== undefined) {
      const addedText = extractAddedDiffLines(originalCode, patchedCode).join('\n')
      const hasAtomicMechanism =
        /\b(?:for\s+update|pg_advisory(?:_xact)?_lock|on\s+conflict|compareAndSwap|acquireLock|withLock|withTransaction|BEGIN\b[\s\S]{0,400}COMMIT\b|idempotency[_-]?key|unique\s+constraint|claimJob|claim\w*\(|mutex|semaphore|lock\s*\(|atomic\w*|SERIALIZABLE)\b/i.test(
          addedText
        )
      if (hasAtomicMechanism) return null
    }
    return 'Partial fix only — still lacks an atomic lock, claim, transaction, or idempotency key to prevent concurrent duplicates.'
  }
  if (/\b(?:idor|object[- ]level\s+auth|tenant\s+isolation|ownership\s+check)\b/i.test(text)) {
    return 'Verify authenticated caller ownership check end-to-end against session/auth middleware.'
  }
  if (/\b(?:backfill|existing\s+rows|live\s+table|migration\s+rollout|zero[- ]downtime)\b/i.test(text)) {
    return 'Review migration rollout and backfill plan on staging/production data.'
  }
  return null
}

/**
 * Return only the lines newly added or modified compared to originalCode.
 */
export function extractAddedDiffLines(
  originalCode: string,
  patchedCode: string
): string[] {
  const origSet = new Map<string, number>()
  for (const line of originalCode.replace(/\r\n/g, '\n').split('\n')) {
    const k = line.trim()
    if (!k) continue
    origSet.set(k, (origSet.get(k) || 0) + 1)
  }

  const added: string[] = []
  for (const line of patchedCode.replace(/\r\n/g, '\n').split('\n')) {
    const k = line.trim()
    if (!k) continue
    const count = origSet.get(k) || 0
    if (count > 0) {
      origSet.set(k, count - 1)
    } else {
      added.push(line)
    }
  }
  return added
}

export interface PostCheckResult {
  passed: boolean
  failures: string[]
  appliedRules: string[]
}

/**
 * Class-specific deterministic post-checks so autofixes actually finish the job.
 */
export function runClassSpecificPostChecks(
  title: string,
  description: string,
  originalCode: string,
  patchedCode: string,
  _language: string
): PostCheckResult {
  const issueText = `${title}\n${description}`
  const addedText = extractAddedDiffLines(originalCode, patchedCode).join('\n')
  const failures: string[] = []
  const appliedRules: string[] = []

  if (originalCode.replace(/\r\n/g, '\n') === patchedCode.replace(/\r\n/g, '\n')) {
    return {
      passed: false,
      failures: ['Patch produced no effective code change'],
      appliedRules: ['no-op-check']
    }
  }

  // Rule 1: SQL injection -> parameterized placeholders OR explicit SECURITY comment
  if (/\b(?:sql\s*injection|sqli|unparameterized\s+sql|interpolated\s+sql)\b/i.test(issueText)) {
    appliedRules.push('sqli-remediation')
    const hasParameterized =
      /\$\d+\b/.test(addedText) ||
      /%s\b/.test(addedText) ||
      /%\(\w+\)s/.test(addedText) ||
      /,\s*\[[^\]]*\]/.test(addedText) ||
      /,\s*\([^)]+\)/.test(addedText) ||
      /\.prepare\s*\(/.test(addedText) ||
      /\?\s*[,)"'`]/.test(addedText) ||
      /sql\.Named\b|pg\.query\b|parametrized|parameterized/i.test(addedText)
    const hasSecurityComment = /(?:\/\/|#|--|\/\*)\s*SECURITY:/i.test(addedText)
    if (!hasParameterized && !hasSecurityComment) {
      failures.push(
        'SQLi post-check failed: diff must use parameterized placeholders ($1/?/%s) or include an explicit // SECURITY: comment explaining why escaping is required.'
      )
    }
  }

  // Rule 2: SECURITY DEFINER EXECUTE exposure -> REVOKE EXECUTE / ALL FROM PUBLIC / anon
  // Check both addedText and full patchedCode so an earlier atomic commit in the
  // same SQL file that already added REVOKE ALL ... FROM PUBLIC, anon is accepted.
  if (
    /security\s+definer/i.test(issueText) &&
    /\b(?:execute|public|anon|grant|expos)/i.test(issueText)
  ) {
    appliedRules.push('sql-security-definer-revoke')
    const checkSource = `${addedText}\n${patchedCode}`
    const hasRevokePublic =
      /revoke\s+(?:all|execute)\b[\s\S]{0,180}\bfrom\s+[^;]*\bpublic\b/i.test(
        checkSource
      )
    const mentionsAnon = /\banon\b/i.test(issueText)
    const hasRevokeAnon =
      !mentionsAnon ||
      /revoke\s+(?:all|execute)\b[\s\S]{0,180}\bfrom\s+[^;]*\banon\b/i.test(
        checkSource
      )
    if (!hasRevokePublic || !hasRevokeAnon) {
      failures.push(
        'SECURITY DEFINER post-check failed: diff must include REVOKE EXECUTE (or REVOKE ALL) ... FROM PUBLIC' +
          (mentionsAnon ? ', anon' : '') +
          '.'
      )
    }
  }

  // Rule 3: Timing-unsafe compare (== on HMAC/secret) -> constant-time compare
  if (
    /\b(?:timing[- ]unsafe|timing\s+attack|constant[- ]time|compare_digest|timingsafeequal)\b/i.test(
      issueText
    ) ||
    (/\bhmac\b/i.test(issueText) && /(?:==|===|!=|!==)/.test(issueText))
  ) {
    appliedRules.push('constant-time-compare')
    const hasConstantTime =
      /\b(?:hmac\.compare_digest|compare_digest|timingSafeEqual|ConstantTimeCompare|ConstantTimeEq|secure_compare)\b/.test(
        addedText
      )
    if (!hasConstantTime) {
      failures.push(
        'Timing-unsafe comparison post-check failed: diff must use hmac.compare_digest, crypto.timingSafeEqual, or constant-time equivalent.'
      )
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    appliedRules
  }
}

export interface GateCheckResult {
  passed: boolean
  tool: string
  error?: string
  ran?: boolean
}

function validateSqlBasicSyntax(code: string): GateCheckResult {
  const withoutComments = code
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  let parenDepth = 0
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]
    const next = withoutComments[i + 1]
    if (!inSingle && !inDouble && ch === '$' && next === '$') {
      const end = withoutComments.indexOf('$$', i + 2)
      if (end === -1) {
        return {passed: false, tool: 'sql-parse', error: 'Unclosed $$ dollar-quoted block'}
      }
      i = end + 1
      continue
    }
    if (!inDouble && ch === "'") {
      if (inSingle && next === "'") {
        i++
        continue
      }
      inSingle = !inSingle
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (inSingle || inDouble) continue
    if (ch === '(') parenDepth++
    else if (ch === ')') {
      parenDepth--
      if (parenDepth < 0) {
        return {passed: false, tool: 'sql-parse', error: 'Unmatched closing parenthesis in SQL'}
      }
    }
  }
  if (inSingle) return {passed: false, tool: 'sql-parse', error: 'Unclosed single quote in SQL'}
  if (inDouble) return {passed: false, tool: 'sql-parse', error: 'Unclosed double quote in SQL'}
  if (parenDepth !== 0) {
    return {passed: false, tool: 'sql-parse', error: 'Unbalanced parentheses in SQL'}
  }
  return {passed: true, tool: 'sql-parse'}
}

function hasExecutable(cmd: string, args: string[]): boolean {
  try {
    const res = spawnSync(cmd, args, {timeout: 3000, stdio: 'ignore'})
    return !res.error && res.status === 0
  } catch {
    return false
  }
}

/**
 * Run syntax/AST gate using in-process parser plus native toolchain when available.
 */
export function runSyntaxGate(
  workingDir: string,
  filename: string,
  content: string,
  language: string
): GateCheckResult {
  const inProc = validatePatchedSyntax(content, language, filename)
  if (!inProc.astValid || inProc.confidence === 'failed') {
    return {
      passed: false,
      tool: `ast-${language}`,
      error: inProc.reason || 'Syntax validation failed'
    }
  }

  if (language === 'sql') {
    return validateSqlBasicSyntax(content)
  }

  const absFile = path.resolve(workingDir, filename)
  if (!fs.existsSync(absFile)) {
    return {passed: true, tool: `ast-${language}`}
  }

  if (language === 'python') {
    const pyBin = hasExecutable('python3', ['--version'])
      ? 'python3'
      : hasExecutable('python', ['--version'])
        ? 'python'
        : null
    if (pyBin) {
      const res = spawnSync(pyBin, ['-m', 'py_compile', absFile], {
        cwd: workingDir,
        encoding: 'utf8',
        timeout: 15_000
      })
      if (res.status !== 0) {
        return {
          passed: false,
          tool: 'py_compile',
          error: (res.stderr || res.stdout || 'py_compile failed').trim().slice(0, 600)
        }
      }
      return {passed: true, tool: 'py_compile'}
    }
  }

  if (language === 'go' && fs.existsSync(path.join(workingDir, 'go.mod'))) {
    if (hasExecutable('go', ['version'])) {
      const relDir = './' + path.dirname(filename).replace(/\\/g, '/')
      const res = spawnSync('go', ['vet', relDir], {
        cwd: workingDir,
        encoding: 'utf8',
        timeout: 20_000
      })
      if (res.status !== 0) {
        return {
          passed: false,
          tool: 'go vet',
          error: (res.stderr || res.stdout || 'go vet failed').trim().slice(0, 600)
        }
      }
      return {passed: true, tool: 'go vet'}
    }
  }

  if (
    (language === 'typescript' || language === 'javascript') &&
    fs.existsSync(path.join(workingDir, 'tsconfig.json')) &&
    fs.existsSync(path.join(workingDir, 'node_modules', '.bin', 'tsc'))
  ) {
    const tscBin = path.join(workingDir, 'node_modules', '.bin', 'tsc')
    const res = spawnSync(tscBin, ['--noEmit'], {
      cwd: workingDir,
      encoding: 'utf8',
      timeout: 30_000
    })
    if (res.status !== 0) {
      return {
        passed: false,
        tool: 'tsc',
        error: (res.stdout || res.stderr || 'tsc --noEmit failed').trim().slice(0, 600)
      }
    }
    return {passed: true, tool: 'tsc'}
  }

  return {passed: true, tool: `ast-${language}`}
}

export interface DetectedTestRunner {
  runner: string
  command: string
  args: string[]
}

/**
 * Detect a lightweight, immediately runnable test suite in workingDir.
 * Skips runners that require uninstalled node_modules so repos without deps
 * don't falsely fail every fix.
 */
export function detectTestRunner(workingDir: string): DetectedTestRunner | null {
  const pkgPath = path.join(workingDir, 'package.json')
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      const testScript = String(pkg?.scripts?.test || '')
      if (/node\s+--test/.test(testScript)) {
        return {runner: 'node --test', command: 'npm', args: ['test', '--silent']}
      }
      if (
        testScript &&
        !/no test specified/i.test(testScript) &&
        fs.existsSync(path.join(workingDir, 'node_modules'))
      ) {
        return {runner: 'npm test', command: 'npm', args: ['test', '--silent']}
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const hasPyTests =
    fs.existsSync(path.join(workingDir, 'pytest.ini')) ||
    fs.existsSync(path.join(workingDir, 'pyproject.toml')) ||
    fs.existsSync(path.join(workingDir, 'tests'))
  if (hasPyTests && hasExecutable('pytest', ['--version'])) {
    return {
      runner: 'pytest',
      command: 'pytest',
      args: ['-q', '--maxfail=1', '--tb=short']
    }
  }

  return null
}

export interface BaselineTestState {
  runner: DetectedTestRunner | null
  ran: boolean
  passed: boolean
  failingTests: Set<string>
}

export function isLanguageRelevantForRunner(
  language: string,
  runner: DetectedTestRunner
): boolean {
  const lang = (language || '').toLowerCase()
  if (runner.runner === 'pytest') return lang === 'python'
  if (runner.runner === 'node --test' || runner.runner === 'npm test') {
    return ['javascript', 'typescript', 'tsx', 'jsx', 'mjs', 'cjs', 'json'].includes(lang)
  }
  return true
}

/**
 * Extract normalized failing test identifiers from TAP / Node 20 / pytest output.
 */
export function parseFailingTests(output: string, runnerName: string): string[] {
  const found = new Set<string>()
  const lines = String(output || '').split(/\r?\n/)

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (runnerName === 'node --test' || runnerName === 'npm test') {
      const tap = line.match(/^not ok\s+\d+\s*(?:-\s*)?(.+)$/i)
      if (tap) {
        found.add(tap[1].replace(/\s+#.*$/, '').trim().toLowerCase())
        continue
      }
      const spec = line.match(/^(?:✖|×)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/)
      if (spec && !/^failing tests:?$/i.test(spec[1].trim())) {
        found.add(spec[1].trim().toLowerCase())
        continue
      }
    } else if (runnerName === 'pytest') {
      const py = line.match(/^(?:FAILED|ERROR)\s+(\S+)/)
      if (py) {
        found.add(py[1].trim().toLowerCase())
        continue
      }
    }
  }

  if (found.size === 0) {
    const fallback = lines
      .map(l => l.trim())
      .find(l => l && !/^(?:npm|>\s)/.test(l))
    if (fallback) found.add(`exit-fail:${fallback.slice(0, 120).toLowerCase()}`)
  }

  return Array.from(found)
}

function executeTestRunner(
  workingDir: string,
  runner: DetectedTestRunner
): {timedOut: boolean; status: number | null; output: string; timeoutMs: number} {
  const timeoutMs = Number(process.env.PRIX_AUTOFIX_TEST_TIMEOUT_MS) || 30_000
  const useCmd = process.platform === 'win32' && runner.command === 'npm'
  const res = useCmd
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `${runner.command} ${runner.args.join(' ')}`], {
        cwd: workingDir,
        encoding: 'utf8',
        timeout: timeoutMs
      })
    : spawnSync(runner.command, runner.args, {
        cwd: workingDir,
        encoding: 'utf8',
        timeout: timeoutMs
      })
  const output = ((res.stderr || '') + '\n' + (res.stdout || '')).trim()
  return {
    timedOut: Boolean(res.error && (res.error as any).code === 'ETIMEDOUT'),
    status: res.status,
    output,
    timeoutMs
  }
}

/**
 * Capture PR-head baseline test status BEFORE patching so pre-existing
 * unrelated failures never cause valid fixes to be rolled back.
 */
export function captureBaselineTestState(
  workingDir: string,
  runner: DetectedTestRunner | null
): BaselineTestState {
  if (!runner) {
    return {runner: null, ran: false, passed: true, failingTests: new Set()}
  }
  const res = executeTestRunner(workingDir, runner)
  if (res.timedOut) {
    return {
      runner,
      ran: true,
      passed: false,
      failingTests: new Set(['baseline-timeout'])
    }
  }
  if (res.status === 0) {
    return {runner, ran: true, passed: true, failingTests: new Set()}
  }
  return {
    runner,
    ran: true,
    passed: false,
    failingTests: new Set(parseFailingTests(res.output, runner.runner))
  }
}

/**
 * Run detected test suite with a strict timeout, comparing against the PR-head
 * baseline so only NEWLY introduced test failures trigger rollback.
 */
export function runTestGate(
  workingDir: string,
  runner: DetectedTestRunner | null,
  opts?: {baseline?: BaselineTestState; language?: string}
): GateCheckResult {
  if (!runner) {
    return {passed: true, ran: false, tool: 'none'}
  }
  if (opts?.language && !isLanguageRelevantForRunner(opts.language, runner)) {
    return {
      passed: true,
      ran: false,
      tool: `${runner.runner} (skipped:${opts.language})`
    }
  }

  const res = executeTestRunner(workingDir, runner)
  if (res.timedOut) {
    return {
      passed: false,
      ran: true,
      tool: runner.runner,
      error: `${runner.runner} timed out after ${res.timeoutMs}ms`
    }
  }
  if (res.status === 0) {
    return {passed: true, ran: true, tool: runner.runner}
  }

  const baseline = opts?.baseline
  if (baseline && baseline.ran && !baseline.passed) {
    const candidateFailures = parseFailingTests(res.output, runner.runner)
    const newFailures = candidateFailures.filter(f => !baseline.failingTests.has(f))
    if (newFailures.length === 0) {
      return {
        passed: true,
        ran: true,
        tool: `${runner.runner} (0 new failures vs baseline)`
      }
    }
    return {
      passed: false,
      ran: true,
      tool: runner.runner,
      error: `New test failure(s) introduced: ${newFailures.slice(0, 5).join('; ')}`
    }
  }

  return {
    passed: false,
    ran: true,
    tool: runner.runner,
    error: res.output.slice(0, 800) || `${runner.runner} exited with status ${res.status}`
  }
}

/**
 * Map an autofix failure message into a specific skip reason code.
 */
export function classifyFailureReason(errorMessage?: string): FixSkipReason {
  const msg = String(errorMessage || '').toLowerCase()
  if (/timed?\s*out|timeout|etimedout/.test(msg)) return 'llm_timeout'
  if (/duplicate symbol/.test(msg)) return 'duplicate_symbol'
  if (/syntax error|unbalanced delimiter|py_compile|go vet|tsc|unclosed/.test(msg)) {
    return 'syntax_error'
  }
  if (/test_failed|pytest|node --test|npm test|exited with status/.test(msg)) {
    return 'test_failed'
  }
  if (/post-check|validation failed|no effective code change/.test(msg)) {
    return 'failed_validation'
  }
  if (/empty response/.test(msg)) return 'empty_response'
  if (/not found|enoent/.test(msg)) return 'file_not_found'
  return 'patch_failed'
}

/**
 * Build summary counts and validate the hard 100% ledger invariant:
 * fixed + partial + needsHuman + skipped === total
 */
export function buildLedgerSummary(entries: LedgerEntry[]): LedgerSummary {
  let fixed = 0
  let partial = 0
  let needsHuman = 0
  let skipped = 0
  for (const e of entries) {
    if (e.status === 'fixed') fixed++
    else if (e.status === 'partial') partial++
    else if (e.status === 'needs_human') needsHuman++
    else skipped++
  }
  const total = entries.length
  const invariantOk = fixed + partial + needsHuman + skipped === total
  return {total, fixed, partial, needsHuman, skipped, invariantOk, entries}
}

export function assertLedgerInvariant(summary: LedgerSummary): void {
  const accounted =
    summary.fixed + summary.partial + summary.needsHuman + summary.skipped
  if (accounted !== summary.total || summary.entries.length !== summary.total) {
    throw new Error(
      `Fix ledger invariant violated: ${summary.fixed} + ${summary.partial} + ${summary.needsHuman} + ${summary.skipped} = ${accounted} != ${summary.total}`
    )
  }
}

function escapeCell(text: string): string {
  return String(text || '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

/**
 * Render the 100% Finding Ledger Markdown for both the !prix fix comment and PR body.
 */
export function renderLedgerMarkdown(
  summary: LedgerSummary,
  mode: 'default' | 'all'
): string {
  assertLedgerInvariant(summary)

  const lines: string[] = []
  lines.push(`### 📋 Finding Ledger (${summary.total} total — ${mode === 'all' ? '`--all` draft mode' : 'default high-confidence mode'})`)
  lines.push('')
  lines.push(
    `| # | Status | Sev / Conf | Location | Finding | Commit | Note / Reason |`
  )
  lines.push(`|---|--------|------------|----------|---------|--------|---------------|`)

  summary.entries.forEach((e, idx) => {
    const loc = e.filename ? `\`${e.filename}:${e.startLine}\`` : '_summary-only_'
    const title = escapeCell(e.title).slice(0, 72)
    const commit = e.commitSha ? `\`${e.commitSha.slice(0, 7)}\`` : '—'
    const noteParts: string[] = []
    if (e.reason) noteParts.push(`\`${e.reason}\``)
    if (e.suggestionNote) noteParts.push(e.suggestionNote)
    else if (e.gateNote) noteParts.push(e.gateNote)
    const note = escapeCell(noteParts.join(' — ') || '—').slice(0, 140)
    const badge =
      e.status === 'fixed'
        ? '✅ `fixed`'
        : e.status === 'partial'
          ? '⚠️ `partial`'
          : e.status === 'needs_human'
            ? '🧭 `needs_human`'
            : '⏭️ `skipped`'
    lines.push(
      `| ${idx + 1} | ${badge} | ${e.severity} / ${e.confidenceLabel} | ${loc} | ${title} | ${commit} | ${note} |`
    )
  })

  lines.push('')
  lines.push(
    `**Ledger invariant:** \`fixed (${summary.fixed}) + partial (${summary.partial}) + needs_human (${summary.needsHuman}) + skipped (${summary.skipped}) = total (${summary.total})\``
  )

  const hasLowConfSkipped =
    mode === 'default' &&
    summary.entries.some(
      e => e.status === 'skipped' && e.reason === 'low_confidence'
    )
  if (hasLowConfSkipped) {
    lines.push('')
    lines.push(
      `💡 Run \`!prix fix --all\` to attempt medium/low-confidence findings in a Draft PR (same syntax, test, and post-check rollback gates).`
    )
  }

  return lines.join('\n')
}
