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

  // Rule 1: SQL injection -> parameterized placeholders, ORDER BY allowlist, OR explicit SECURITY comment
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
    const hasOrderByAllowlist =
      /\b(?:order\s+by|sort(?:_?by|_?col|_?column|_?dir|_?direction)?|direction|column)\b/i.test(
        `${issueText}\n${originalCode}\n${addedText}`
      ) &&
      (
        /\b(?:allow(?:ed)?_?list|white_?list|allowed_?(?:sort|order|cols?|columns?|dirs?|directions?|fields?)|valid_?(?:sort|order|cols?|columns?|dirs?|directions?|fields?)|sort_?(?:map|columns?|allowlist|whitelist)|order_?(?:map|columns?))\b/i.test(
          `${addedText}\n${patchedCode}`
        ) ||
        /\bnew\s+(?:Set|Map)\s*\(\s*\[[^\]]+\]\s*\)/.test(`${addedText}\n${patchedCode}`) ||
        /\b(?:has|includes|get)\s*\(/.test(addedText) && /\b(?:ASC|DESC)\b/i.test(`${addedText}\n${patchedCode}`) ||
        /\bswitch\s*\([^)]*\)\s*\{[\s\S]{0,400}\breturn\s+['"`][a-zA-Z0-9_.,\s]+['"`]/.test(addedText)
      )
    const hasSecurityComment = /(?:\/\/|#|--|\/\*)\s*SECURITY:/i.test(addedText)
    if (!hasParameterized && !hasOrderByAllowlist && !hasSecurityComment) {
      failures.push(
        'SQLi post-check failed: diff must use parameterized placeholders ($1/?/%s), an explicit ORDER BY allowlist, or a // SECURITY: comment explaining why escaping is required.'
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

export interface TargetLocalityResult {
  passed: boolean
  changedOriginalLines: number[]
  windowStart: number
  windowEnd: number
  reason?: string
}

/**
 * Compute 1-based line numbers in originalCode that were modified, deleted,
 * or adjacent to an insertion in patchedCode (handles multiple hunks).
 */
export function findChangedOriginalLines(
  originalCode: string,
  patchedCode: string
): number[] {
  const origLines = originalCode.replace(/\r\n/g, '\n').split('\n')
  const patchLines = patchedCode.replace(/\r\n/g, '\n').split('\n')

  // Trim shared prefix/suffix first to keep LCS small and fast
  let p = 0
  while (
    p < origLines.length &&
    p < patchLines.length &&
    origLines[p] === patchLines[p]
  ) {
    p++
  }
  let origEnd = origLines.length - 1
  let patchEnd = patchLines.length - 1
  while (
    origEnd >= p &&
    patchEnd >= p &&
    origLines[origEnd] === patchLines[patchEnd]
  ) {
    origEnd--
    patchEnd--
  }

  if (p > origEnd && p > patchEnd) return []

  const a = origLines.slice(p, origEnd + 1)
  const b = patchLines.slice(p, patchEnd + 1)
  const n = a.length
  const m = b.length

  // Pure insertion at line p
  if (n === 0) return [Math.max(1, Math.min(origLines.length, p + 1))]
  // Pure deletion of lines [p+1 .. origEnd+1]
  if (m === 0) {
    return a.map((_, i) => p + i + 1)
  }

  // Exact LCS diff when diff slice is reasonably sized
  if (n * m <= 250_000) {
    const dp = new Int32Array((n + 1) * (m + 1))
    const stride = m + 1
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + j + 1] + 1
        } else {
          const down = dp[(i + 1) * stride + j]
          const right = dp[i * stride + j + 1]
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }
    const changed = new Set<number>()
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        i++
        j++
      } else if (i < n && (j === m || dp[(i + 1) * stride + j] >= dp[i * stride + j + 1])) {
        changed.add(p + i + 1)
        i++
      } else {
        // Insertion adjacent to original line p + i
        changed.add(Math.max(1, Math.min(origLines.length, p + i + 1)))
        j++
      }
    }
    return Array.from(changed).sort((x, y) => x - y)
  }

  // Fallback for very large diffs: report changed span boundaries
  const lines: number[] = []
  for (let k = p; k <= origEnd; k++) lines.push(k + 1)
  return lines
}

/**
 * Verify that an autofix patch actually modified the flagged line or containing
 * function region (never falsely marking an unrelated function edit as `fixed`).
 */
export function verifyPatchTargetsLocation(
  originalCode: string,
  patchedCode: string,
  targetStartLine: number,
  targetEndLine: number,
  opts?: {
    containingFunction?: {startLine: number; endLine: number; name?: string}
    maxDriftLines?: number
  }
): TargetLocalityResult {
  const changed = findChangedOriginalLines(originalCode, patchedCode)
  const drift = opts?.maxDriftLines ?? 15
  const fn = opts?.containingFunction
  const windowStart = fn
    ? Math.max(1, fn.startLine - 3)
    : Math.max(1, targetStartLine - drift)
  const windowEnd = fn
    ? Math.max(windowStart, fn.endLine + 3)
    : Math.max(windowStart, targetEndLine + drift)

  if (changed.length === 0) {
    return {
      passed: false,
      changedOriginalLines: [],
      windowStart,
      windowEnd,
      reason: 'Patch produced no effective code change'
    }
  }

  const hitsTarget = changed.some(ln => ln >= windowStart && ln <= windowEnd)
  if (!hitsTarget) {
    const minEdited = changed[0]
    const maxEdited = changed[changed.length - 1]
    const editedRange = minEdited === maxEdited ? `L${minEdited}` : `L${minEdited}-L${maxEdited}`
    const targetDesc = fn?.name
      ? `${fn.name} (L${fn.startLine}-L${fn.endLine})`
      : `L${targetStartLine}-L${targetEndLine}`
    return {
      passed: false,
      changedOriginalLines: changed,
      windowStart,
      windowEnd,
      reason: `Off-target patch: edited ${editedRange} instead of flagged region ${targetDesc}`
    }
  }

  return {passed: true, changedOriginalLines: changed, windowStart, windowEnd}
}

/**
 * Detect newly added helper functions that are defined inside the patch but
 * never called/referenced anywhere else in the patched file.
 */
export function findUncalledAddedHelpers(
  originalCode: string,
  patchedCode: string,
  language: string
): string[] {
  const addedLines = extractAddedDiffLines(originalCode, patchedCode)
  if (addedLines.length === 0) return []

  const uncalled: string[] = []
  const seen = new Set<string>()
  const defPatterns: RegExp[] = []
  if (language === 'python') {
    defPatterns.push(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/)
  } else if (language === 'typescript' || language === 'javascript') {
    defPatterns.push(
      /^(?!\s*export\b)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]/,
      /^(?!\s*export\b)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/
    )
  } else if (language === 'go') {
    // Only unexported lowercase Go helpers
    defPatterns.push(/^func\s+([a-z]\w*)\s*\(/)
  } else if (language === 'rust') {
    // Only non-pub Rust helpers
    defPatterns.push(/^\s*(?:async\s+)?fn\s+([a-z_]\w*)\s*[<(]/)
  }

  if (defPatterns.length === 0) return []

  const fullPatched = patchedCode.replace(/\r\n/g, '\n')
  const origNorm = originalCode.replace(/\r\n/g, '\n')
  for (const line of addedLines) {
    for (const re of defPatterns) {
      const m = line.match(re)
      if (!m) continue
      const name = m[1]
      if (!name || name.length < 3 || seen.has(name)) continue
      // Skip dunder methods / test functions / functions that already existed
      if (/^__\w+__$|^test_/i.test(name)) continue
      if (new RegExp(`\\b${name}\\b`).test(origNorm)) continue
      seen.add(name)

      // Strip comment lines before counting references so a comment mentioning the helper doesn't count
      const codeOnly = fullPatched
        .split('\n')
        .filter(l => {
          const t = l.trim()
          return !t.startsWith('//') && !t.startsWith('#') && !t.startsWith('*')
        })
        .join('\n')
      const matches = codeOnly.match(new RegExp(`\\b${name}\\b`, 'g')) || []
      if (matches.length <= 1) {
        uncalled.push(name)
      }
    }
  }
  return uncalled
}

const IGNORED_TS_SEMANTIC_CODES = new Set([
  2307, // Cannot find module (no node_modules in temp checkout)
  2580, // Cannot find name 'process' / 'require' / 'Buffer'
  2584, // Cannot find name 'document' / 'console'
  2591, // Cannot find name 'node' global
  2503, // Cannot find namespace
  2688, // Cannot find type definition file
  2792, // Cannot find module (node16)
  7016, // Could not find declaration file
  2304, // Cannot find name (unresolved global/ambient)
  2318  // Cannot find global type
])

function collectTsSemanticDiagnostics(
  ts: typeof import('typescript'),
  filename: string,
  code: string
): Array<{code: number; message: string; line: number}> {
  const lower = filename.toLowerCase()
  const virtualName = lower.endsWith('.tsx')
    ? '__prix_check__.tsx'
    : '__prix_check__.ts'
  const compilerOptions: import('typescript').CompilerOptions = {
    noEmit: true,
    strict: false,
    skipLibCheck: true,
    allowJs: false,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    jsx: lower.endsWith('.tsx') ? ts.JsxEmit.ReactJSX : undefined,
    noLib: false
  }
  const defaultHost = ts.createCompilerHost(compilerOptions, true)
  const host: import('typescript').CompilerHost = {
    ...defaultHost,
    getSourceFile: (name, langVersion) => {
      if (name === virtualName) {
        return ts.createSourceFile(name, code, langVersion, true)
      }
      return defaultHost.getSourceFile(name, langVersion)
    },
    fileExists: name => name === virtualName || defaultHost.fileExists(name),
    readFile: name => (name === virtualName ? code : defaultHost.readFile(name)),
    writeFile: () => {}
  }
  const program = ts.createProgram([virtualName], compilerOptions, host)
  const sf = program.getSourceFile(virtualName)
  if (!sf) return []
  const diags = program.getSemanticDiagnostics(sf)
  const out: Array<{code: number; message: string; line: number}> = []
  for (const d of diags) {
    if (IGNORED_TS_SEMANTIC_CODES.has(d.code)) continue
    const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ')
    const line =
      typeof d.start === 'number'
        ? sf.getLineAndCharacterOfPosition(d.start).line + 1
        : 1
    out.push({code: d.code, message: msg, line})
  }
  return out
}

/**
 * Baseline-relative in-process TypeScript semantic check using the bundled
 * `typescript` API so union/type errors are caught even when the target repo
 * has no local node_modules/.bin/tsc.
 */
export function runTypecheckGate(
  filename: string,
  originalCode: string,
  patchedCode: string,
  language: string
): GateCheckResult {
  const lower = filename.toLowerCase()
  const isTs = language === 'typescript' && /\.(?:ts|tsx|mts|cts)$/i.test(lower)
  if (!isTs) return {passed: true, ran: false, tool: 'none'}
  try {
    const ts = require('typescript') as typeof import('typescript')
    const baseDiags = collectTsSemanticDiagnostics(ts, filename, originalCode)
    const patchDiags = collectTsSemanticDiagnostics(ts, filename, patchedCode)
    const baseKeyCounts = new Map<string, number>()
    for (const d of baseDiags) {
      const k = `${d.code}:${d.message}`
      baseKeyCounts.set(k, (baseKeyCounts.get(k) || 0) + 1)
    }
    const newErrors: Array<{code: number; message: string; line: number}> = []
    for (const d of patchDiags) {
      const k = `${d.code}:${d.message}`
      const left = baseKeyCounts.get(k) || 0
      if (left > 0) {
        baseKeyCounts.set(k, left - 1)
      } else {
        newErrors.push(d)
      }
    }
    if (newErrors.length > 0) {
      const summary = newErrors
        .slice(0, 3)
        .map(e => `L${e.line} TS${e.code}: ${e.message}`)
        .join('; ')
      return {passed: false, ran: true, tool: 'ts-typecheck', error: summary}
    }
    return {passed: true, ran: true, tool: 'ts-typecheck'}
  } catch {
    return {passed: true, ran: false, tool: 'ts-typecheck (unavailable)'}
  }
}

/**
 * Run syntax/AST gate using in-process parser plus native toolchain when available.
 */
export function runSyntaxGate(
  workingDir: string,
  filename: string,
  content: string,
  language: string,
  originalCode?: string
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
    if (originalCode !== undefined && language === 'typescript') {
      return runTypecheckGate(filename, originalCode, content, language)
    }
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

  if (originalCode !== undefined && language === 'typescript') {
    const tc = runTypecheckGate(filename, originalCode, content, language)
    if (!tc.passed || tc.ran) return tc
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
