/**
 * PRIX Static Analysis Module
 *
 * Runs deterministic checks BEFORE any LLM call:
 * 1. Built-in zero-latency secret/credential scanner
 * 2. Optional auto-detected CLI engines (oxlint, ruff, semgrep)
 * 3. Safe lightweight syntax/bug heuristics fallback
 */

import {spawnSync} from 'child_process'
import {mkdtempSync, writeFileSync, rmSync} from 'fs'
import {tmpdir} from 'os'
import * as path from 'path'
import {reviewSqlMigrations} from './connected/database-review'

export interface StaticAnalysisFinding {
  line?: number
  severity: 'error' | 'warning'
  message: string
  rule?: string
  tool?: 'secrets' | 'oxlint' | 'ruff' | 'semgrep' | 'heuristic'
}

export interface StaticAnalysisResult {
  filename: string
  findings: StaticAnalysisFinding[]
}

const SECRET_PATTERNS: Array<{rule: string; regex: RegExp; message: string}> = [
  {
    rule: 'secret-aws-key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    message: 'Possible hardcoded AWS Access Key ID detected'
  },
  {
    rule: 'secret-github-token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/,
    message: 'Possible hardcoded GitHub token detected'
  },
  {
    rule: 'secret-openai-key',
    regex: /\bsk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{24,}\b/,
    message: 'Possible hardcoded OpenAI / OpenRouter API key detected'
  },
  {
    rule: 'secret-hf-token',
    regex: /\bhf_[A-Za-z0-9]{30,}\b/,
    message: 'Possible hardcoded Hugging Face token detected'
  },
  {
    rule: 'secret-private-key',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    message: 'Private key material detected in source code'
  },
  {
    rule: 'secret-groq-key',
    regex: /\bgsk_[A-Za-z0-9]{24,}\b/,
    message: 'Possible hardcoded Groq API key detected'
  },
  {
    rule: 'secret-slack-token',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
    message: 'Possible hardcoded Slack token detected'
  },
  {
    rule: 'secret-stripe-key',
    regex: /\bsk_(?:live|test)_[A-Za-z0-9]{24,}\b/,
    message: 'Possible hardcoded Stripe secret key detected'
  }
]

const cliAvailabilityCache = new Map<string, boolean>()

function isCliAvailable(bin: string): boolean {
  if (cliAvailabilityCache.has(bin)) {
    return cliAvailabilityCache.get(bin)!
  }
  const res = spawnSync(bin, ['--version'], {
    stdio: 'ignore',
    timeout: 3000
  })
  const ok = res.status === 0
  cliAvailabilityCache.set(bin, ok)
  return ok
}

/**
 * Built-in secret leak scanner (runs in microseconds, zero external deps).
 */
export function scanForSecrets(content: string): StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = []
  const lines = content.split('\n')

  lines.forEach((line, idx) => {
    const trimmed = line.trim()
    // Ignore obvious placeholders / examples
    if (/your_.*_here|example|placeholder|dummy|REDACTED/i.test(trimmed)) return

    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(line)) {
        findings.push({
          line: idx + 1,
          severity: 'error',
          message: pattern.message,
          rule: pattern.rule,
          tool: 'secrets'
        })
      }
    }
  })

  return findings
}

function withTempFile<T>(filename: string, content: string, fn: (fullPath: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), 'prix-scan-'))
  const safeBase = path.basename(filename) || 'file.txt'
  const fullPath = path.join(dir, safeBase)
  writeFileSync(fullPath, content, 'utf8')
  try {
    return fn(fullPath)
  } finally {
    try {
      rmSync(dir, {recursive: true, force: true})
    } catch {}
  }
}

function runOxlint(filePath: string): StaticAnalysisFinding[] {
  if (!isCliAvailable('oxlint')) return []
  try {
    const res = spawnSync('oxlint', ['--format', 'json', filePath], {
      encoding: 'utf8',
      timeout: 8000
    })
    if (!res.stdout) return []
    const parsed = JSON.parse(res.stdout)
    const diagnostics = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : []
    return diagnostics.slice(0, 25).map((d: any) => ({
      line: d.labels?.[0]?.span?.line || d.line,
      severity: d.severity === 'error' ? 'error' : 'warning',
      message: d.message || 'Oxlint issue',
      rule: d.code || 'oxlint',
      tool: 'oxlint' as const
    }))
  } catch {
    return []
  }
}

function runRuff(filePath: string): StaticAnalysisFinding[] {
  if (!isCliAvailable('ruff')) return []
  try {
    const res = spawnSync('ruff', ['check', '--output-format', 'json', filePath], {
      encoding: 'utf8',
      timeout: 8000
    })
    if (!res.stdout) return []
    const parsed = JSON.parse(res.stdout)
    if (!Array.isArray(parsed)) return []
    return parsed.slice(0, 25).map((d: any) => ({
      line: d.location?.row,
      severity: 'warning',
      message: d.message || 'Ruff issue',
      rule: d.code || 'ruff',
      tool: 'ruff' as const
    }))
  } catch {
    return []
  }
}

function runSemgrep(filePath: string): StaticAnalysisFinding[] {
  if (!isCliAvailable('semgrep')) return []
  try {
    const res = spawnSync(
      'semgrep',
      ['scan', '--quiet', '--json', '--config', 'auto', filePath],
      {encoding: 'utf8', timeout: 15000}
    )
    if (!res.stdout) return []
    const parsed = JSON.parse(res.stdout)
    const results = Array.isArray(parsed?.results) ? parsed.results : []
    return results.slice(0, 25).map((r: any) => ({
      line: r.start?.line,
      severity: r.extra?.severity === 'ERROR' ? 'error' : 'warning',
      message: r.extra?.message || r.check_id || 'Semgrep finding',
      rule: r.check_id || 'semgrep',
      tool: 'semgrep' as const
    }))
  } catch {
    return []
  }
}

/**
 * Lightweight fallback heuristics for security/runtime footguns when CLI
 * linters are not installed.
 */
function runLightHeuristics(content: string, ext: string, filename = ''): StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = []
  const lines = content.split('\n')
  const isJsTs = ext === 'ts' || ext === 'tsx' || ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs'
  const isTestOrSpec = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[a-z0-9]+$/i.test(
    filename.replace(/\\/g, '/')
  )
  const usesHmac = isJsTs && /\bcreateHmac\s*\(/.test(content)
  const hasTimingSafeEqual = isJsTs && /\btimingSafeEqual\s*\(/.test(content)
  const hasProtoGuard = /__proto__|prototype|constructor/.test(content)
  const hasPathContainment = /\.startsWith\s*\(/.test(content)

  lines.forEach((line, idx) => {
    const lineNum = idx + 1
    const trimmed = line.trim()
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) {
      return
    }

    if (/\beval\s*\(/.test(line)) {
      findings.push({
        line: lineNum,
        severity: 'error',
        message: 'Avoid eval() — potential code injection risk',
        rule: 'no-eval',
        tool: 'heuristic'
      })
    }

    if (isJsTs) {
      if (/dangerouslySetInnerHTML/.test(line)) {
        findings.push({
          line: lineNum,
          severity: 'warning',
          message: 'dangerouslySetInnerHTML used — ensure input is sanitized',
          rule: 'xss-dangerously-set-html',
          tool: 'heuristic'
        })
      }
      // Ignore Postgres positional parameter placeholders like LIMIT $${params.length}
      const lineWithoutParamPlaceholders = line.replace(/\$\$\{[^}]+\}/g, '$N')
      if (/\b(?:SELECT|INSERT|UPDATE|DELETE)\b.*\$\{/i.test(lineWithoutParamPlaceholders)) {
        findings.push({
          line: lineNum,
          severity: 'error',
          message: 'Possible SQL injection via string interpolation',
          rule: 'sql-injection',
          tool: 'heuristic'
        })
      }

      // Timing-unsafe HMAC/signature comparison (skip .length, null/undefined/bool checks, and timingSafeEqual files)
      if (
        usesHmac &&
        !hasTimingSafeEqual &&
        /\b(?:sig(?:nature)?|expected|digest|mac|hmac)\b(?!\.length)\s*[!=]==\s*(?!(?:null|undefined|true|false)\b)[a-zA-Z_$][\w$]*/i.test(
          line
        )
      ) {
        findings.push({
          line: lineNum,
          severity: 'error',
          message: 'Timing-unsafe signature comparison — use crypto.timingSafeEqual()',
          rule: 'timing-unsafe-comparison',
          tool: 'heuristic'
        })
      }

      // Auth token persisted in browser localStorage/sessionStorage
      if (
        !isTestOrSpec &&
        /\b(?:localStorage|sessionStorage)\??\.setItem\s*\(\s*['"`][^'"`]*(?:token|jwt|session|secret|credential|auth|api[_-]?key|bearer)[^'"`]*['"`]/i.test(
          line
        )
      ) {
        findings.push({
          line: lineNum,
          severity: 'warning',
          message: 'Auth token stored in browser storage — vulnerable to XSS; prefer HttpOnly cookies',
          rule: 'insecure-token-storage',
          tool: 'heuristic'
        })
      }

      // Secret/token passed in URL query string
      if (!isTestOrSpec && /[?&](?:access_token|auth_token|api_key|bearer|token|secret)=\s*\$\{/i.test(line)) {
        findings.push({
          line: lineNum,
          severity: 'warning',
          message: 'Credential or token passed in URL query string — may leak via logs or Referer headers',
          rule: 'token-in-query-string',
          tool: 'heuristic'
        })
      }

      // Unencoded query parameter interpolated into request URL
      if (/[?&][a-zA-Z0-9_-]+=\$\{(?!\s*encodeURIComponent\s*\()[^}]*\bquery\.[a-zA-Z0-9_]+[^}]*\}/.test(line)) {
        findings.push({
          line: lineNum,
          severity: 'warning',
          message: 'Unencoded query parameter interpolated into URL — wrap with encodeURIComponent()',
          rule: 'unencoded-query-param',
          tool: 'heuristic'
        })
      }

      // Path traversal via fs.*(path.join(..., userVar)) without basename or startsWith guard
      if (
        /\bfs\.(?:readFile|readFileSync|createReadStream)\s*\(\s*path\.join\s*\([^,]+,\s*(?!path\.basename\s*\()/.test(
          line
        ) &&
        !hasPathContainment
      ) {
        findings.push({
          line: lineNum,
          severity: 'error',
          message: 'Possible path traversal — validate resolved path starts with allowed root directory',
          rule: 'path-traversal',
          tool: 'heuristic'
        })
      }

      // Unbounded while (true) loop containing retry/continue in async context
      if (/\bwhile\s*\(\s*true\s*\)/.test(line)) {
        const window = lines.slice(idx, idx + 12).join('\n')
        if (/\bcontinue\b/.test(window) && !/\bbreak\b/.test(window) && /\bawait\b/.test(window)) {
          findings.push({
            line: lineNum,
            severity: 'warning',
            message: 'Unbounded while(true) retry loop — add a maximum attempt limit and backoff',
            rule: 'unbounded-retry-loop',
            tool: 'heuristic'
          })
        }
      }

      // Prototype pollution risk in dynamic object merge without key guard
      if (!isTestOrSpec && /\bObject\.keys\s*\(/.test(line) && !hasProtoGuard) {
        const window = lines.slice(idx, idx + 12).join('\n')
        if (/\[\s*key\s*\]\s*=/.test(window) && /\bmerge\w*\s*\(/i.test(window)) {
          findings.push({
            line: lineNum,
            severity: 'error',
            message: 'Possible prototype pollution — block __proto__, constructor, and prototype keys',
            rule: 'prototype-pollution-risk',
            tool: 'heuristic'
          })
        }
      }

      // Unescaped template literal interpolation inside HTML element
      const htmlTagMatch = !isTestOrSpec
        ? line.match(/`[^`]*<[a-z][a-z0-9-]*[^>]*\$\{[^}]+\}[^`]*`/i)
        : null
      if (htmlTagMatch) {
        const interpolations = [...htmlTagMatch[0].matchAll(/\$\{([^}]+)\}/g)].map(m => m[1].trim())
        const hasUnescaped = interpolations.some(
          expr => !/^(?:escapeHtml|escape|sanitize|DOMPurify\.sanitize)\s*\(/.test(expr)
        )
        if (hasUnescaped) {
          findings.push({
            line: lineNum,
            severity: 'error',
            message: 'Unescaped value interpolated into HTML template literal — possible XSS risk',
            rule: 'xss-template-html',
            tool: 'heuristic'
          })
        }
      }
    }

    if (ext === 'py') {
      if (
        /\b(?:pickle\.loads|yaml\.load\s*\((?!.*Loader=\s*yaml\.SafeLoader))/.test(
          line
        )
      ) {
        findings.push({
          line: lineNum,
          severity: 'error',
          message: 'Unsafe deserialization detected — use yaml.safe_load() or avoid pickle.loads()',
          rule: 'unsafe-deserialization',
          tool: 'heuristic'
        })
      }

      // Flag Python Optional[str] / str | None parameters calling .strip()/.lower()/.upper()
      // after only an `is None` check without an `isinstance(x, str)` guard.
      const defMatch = line.match(/^\s*def\s+\w+\s*\(([^)]*)\)/)
      if (defMatch) {
        const params = defMatch[1].matchAll(/(\w+)\s*:\s*(?:Optional\[\s*str\s*\]|str\s*\|\s*None|None\s*\|\s*str)/g)
        const defIndent = (line.match(/^\s*/) || [''])[0].length
        for (const pm of params) {
          const param = pm[1]
          let hasIsInstance = false
          for (let j = idx + 1; j < Math.min(lines.length, idx + 35); j++) {
            const bodyLine = lines[j]
            if (!bodyLine.trim()) continue
            const bodyIndent = (bodyLine.match(/^\s*/) || [''])[0].length
            if (bodyIndent <= defIndent && !bodyLine.trim().startsWith('#')) break
            if (new RegExp(`\\bisinstance\\s*\\(\\s*${param}\\s*,\\s*str\\b`).test(bodyLine)) {
              hasIsInstance = true
              break
            }
            if (
              !hasIsInstance &&
              new RegExp(`\\b${param}\\.(?:strip|lstrip|rstrip|lower|upper)\\s*\\(`).test(bodyLine)
            ) {
              findings.push({
                line: j + 1,
                severity: 'warning',
                message: `\`${param}\` is typed Optional[str] and calls a string method without \`isinstance(${param}, str)\` — non-string inputs raise AttributeError`,
                rule: 'py-optional-str-missing-isinstance',
                tool: 'heuristic'
              })
              break
            }
          }
        }
      }
    }

      // ReDoS catastrophic backtracking risk in regex literals / new RegExp()
      if (
        isJsTs &&
        !isTestOrSpec &&
        (/(?:\/(?![/*])[^/\n]{3,}\/[gimsuy]*|new\s+RegExp\s*\()/.test(line)) &&
        /\([^()\\]*[+*][^()\\]*\)\s*[+*{]/.test(line)
      ) {
        findings.push({
          line: lineNum,
          severity: 'warning',
          message: 'Possible ReDoS (catastrophic backtracking) — nested quantifier detected in regex; simplify or bound input length',
          rule: 'redos-regex',
          tool: 'heuristic'
        })
      }

    // ReDoS check for Python re.compile/match/search/fullmatch
    if (
      ext === 'py' &&
      !isTestOrSpec &&
      /\bre\.(?:compile|match|search|fullmatch|sub)\s*\(/.test(line) &&
      /\([^()\\]*[+*][^()\\]*\)\s*[+*{]/.test(line)
    ) {
      findings.push({
        line: lineNum,
        severity: 'warning',
        message: 'Possible ReDoS (catastrophic backtracking) — nested quantifier detected in regex; simplify or bound input length',
        rule: 'redos-regex',
        tool: 'heuristic'
      })
    }

    // Nested O(n²) loop over the same collection (Go / JS / TS / Python)
    if (!isTestOrSpec) {
      const goRange = ext === 'go' ? line.match(/^\s*for\s+[^;]*\brange\s+([A-Za-z_][\w.]*)/) : null
      const jsForOf = isJsTs ? line.match(/^\s*for\s*\([^)]*\bof\s+([A-Za-z_$][\w$.]*)/) : null
      const pyForIn = ext === 'py' ? line.match(/^\s*for\s+\w+(?:\s*,\s*\w+)?\s+in\s+([A-Za-z_][\w.]*)/) : null
      const outerColl = goRange?.[1] || jsForOf?.[1] || pyForIn?.[1]
      if (outerColl) {
        const outerIndent = (line.match(/^\s*/) || [''])[0].length
        for (let j = idx + 1; j < Math.min(lines.length, idx + 14); j++) {
          const inner = lines[j]
          if (!inner.trim() || inner.trim().startsWith('//') || inner.trim().startsWith('#')) continue
          const innerIndent = (inner.match(/^\s*/) || [''])[0].length
          if (innerIndent <= outerIndent && !inner.trim().startsWith('}')) break
          const innerSame =
            (ext === 'go' && new RegExp(`\\bfor\\s+[^;]*\\brange\\s+${outerColl.replace(/\./g, '\\.')}\\b`).test(inner)) ||
            (isJsTs && new RegExp(`\\bfor\\s*\\([^)]*\\bof\\s+${outerColl.replace(/\./g, '\\.')}\\b`).test(inner)) ||
            (ext === 'py' && new RegExp(`\\bfor\\s+\\w+(?:\\s*,\\s*\\w+)?\\s+in\\s+${outerColl.replace(/\./g, '\\.')}\\b`).test(inner))
          if (innerSame) {
            findings.push({
              line: j + 1,
              severity: 'warning',
              message: `Nested loop over \`${outerColl}\` causes O(n²) quadratic time — consider indexing with a map/set`,
              rule: 'quadratic-loop',
              tool: 'heuristic'
            })
            break
          }
        }
      }
    }

    // Floating-point currency/fee calculation without explicit rounding (JS/TS)
    const moneyVar =
      '(?:fee|tax|discount|amount|price|total|subtotal|commission|payout|refund|charge|gross|net|usd|dollars|cents|eur|gbp|inr|salary|revenue|balance|cost|minor|major|principal|wage|invoice|bill|credit|debit|payment|order|settlement|disbursement|sum)'
    const rateVar = '(?:rate|pct|percent|fee|tax|ratio|multiplier|commission|fx|factor|share|margin|markup|interest|bps)'
    if (
      isJsTs &&
      !isTestOrSpec &&
      (new RegExp(`\\b\\w*${moneyVar}\\w*\\s*\\*\\s*(?:\\(\\s*[^)]*\\b\\w*${rateVar}\\w*\\b[^)]*\\)|\\w*${rateVar}\\w*\\b|0?\\.\\d+)`, 'i').test(line) ||
        new RegExp(`\\b\\w*${rateVar}\\w*\\s*\\*\\s*\\w*${moneyVar}\\w*\\b`, 'i').test(line))
    ) {
      // Only honor rounding on the same code line or an enclosing line ending with '(' (strip comments!)
      const prevLine = (lines[idx - 1] || '').replace(/\/\/.*$/, '').trim()
      const currCode = line.replace(/\/\/.*$/, '')
      const checkRegion = prevLine.endsWith('(') ? `${prevLine}\n${currCode}` : currCode
      if (!/\b(?:Math\.(?:round|floor|ceil|trunc)|toFixed|Decimal|round\w*)\s*\(/i.test(checkRegion)) {
        findings.push({
          line: lineNum,
          severity: 'warning',
          message: 'Floating-point currency/fee math without explicit rounding — may produce fractional precision drift',
          rule: 'unrounded-currency-math',
          tool: 'heuristic'
        })
      }
    }
  })

  return findings
}

/**
 * Main static analysis entrypoint.
 * Always runs built-in secret scanning + auto-detected CLI analyzers + lightweight heuristics.
 */
export async function analyzeStatic(
  content: string,
  filename: string
): Promise<StaticAnalysisResult> {
  const ext = filename.split('.').pop()?.toLowerCase() || ''
  const findings: StaticAnalysisFinding[] = [...scanForSecrets(content)]

  const isJsTs = ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs'].includes(ext)
  const isPy = ext === 'py'

  if (isJsTs || isPy) {
    const cliFindings = withTempFile(filename, content, fullPath => {
      const collected: StaticAnalysisFinding[] = []
      if (isJsTs) collected.push(...runOxlint(fullPath))
      if (isPy) collected.push(...runRuff(fullPath))
      collected.push(...runSemgrep(fullPath))
      return collected
    })
    findings.push(...cliFindings)
  }

  findings.push(...runLightHeuristics(content, ext, filename))

  if (ext === 'sql') {
    const sqlRes = reviewSqlMigrations([{filePath: filename, sql: content}], {provider: 'supabase'})
    const lines = content.split(/\r?\n/)
    for (const f of sqlRes.findings) {
      if (f.severity !== 'critical' && f.severity !== 'high' && f.severity !== 'medium') continue
      let targetLine = f.line
      if (f.category === 'rls' && f.title.includes('without enabling RLS')) {
        const tblMatch = f.title.match(/`([^`]+)`/)
        if (tblMatch) {
          const tblRe = new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:public\\.)?${tblMatch[1]}\\b`, 'i')
          const idx = lines.findIndex(l => tblRe.test(l))
          if (idx >= 0) targetLine = idx + 1
        }
      }
      findings.push({
        line: targetLine,
        severity: f.severity === 'critical' || f.severity === 'high' ? 'error' : 'warning',
        message: `${f.title} — ${f.recommendation}`,
        rule: `sql-${f.category}`,
        tool: 'heuristic'
      })
    }
  }

  // Deduplicate identical (line, rule) findings
  const seen = new Set<string>()
  const deduped = findings.filter(f => {
    const key = `${f.line ?? 0}:${f.rule ?? ''}:${f.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  return {
    filename,
    findings: deduped
  }
}

/**
 * Format static analysis findings for injection into the LLM prompt.
 */
export function formatStaticAnalysisFindings(
  findings: StaticAnalysisFinding[]
): string {
  if (findings.length === 0) {
    return 'Static analysis: No secrets, syntax errors, or high-signal issues detected.'
  }

  const formatted = findings
    .map(f => {
      const tool = f.tool ? `[${f.tool}] ` : ''
      const line = f.line ? `line ${f.line} ` : ''
      const rule = f.rule ? `[${f.rule}]` : ''
      return `- ${f.severity.toUpperCase()} ${tool}${line}${rule}: ${f.message}`
    })
    .join('\n')

  return `Static analysis detected:\n${formatted}`
}
