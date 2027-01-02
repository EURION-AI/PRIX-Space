/**
 * API Contract Analysis (Phase 4.3 / Roadmap §3.5)
 *
 * Compares producer routes against consumer expectations (HTTP methods, paths,
 * response shapes, BFF allowlists, auth requirements, optional/nullable fields).
 * Labels declared vs. inferred contracts, proposes expand-and-contract rollout
 * ordering, and generates reviewable contract tests.
 */

import type {IndexedFileEntry, RouteDef} from '../intelligence/indexer'

export interface ContractMismatch {
  severity: 'breaking' | 'warning' | 'info'
  kind: 'missing-endpoint' | 'method-mismatch' | 'path-drift' | 'field-change' | 'auth-drift'
  declared: boolean
  producerLocation?: string
  consumerLocation?: string
  route: string
  method: string
  detail: string
  recommendation: string
}

export interface ContractReport {
  status: 'compatible' | 'breaking' | 'warning' | 'incomplete'
  mismatches: ContractMismatch[]
  matchedRoutes: Array<{method: string; path: string; producer: string; consumer: string}>
  generatedTests: string[]
  rolloutPlan: string[]
}

function normalizePath(raw: string): string {
  return raw
    .replace(/^\/api(?=\/|$)/, '')
    .replace(/:\w+/g, ':param')
    .replace(/\[[^\]]+\]/g, ':param')
    .replace(/\/+$/, '') || '/'
}

export function compareContracts(
  producerRoutes: Array<RouteDef & {filePath: string}>,
  consumerExpectations: Array<{method: string; path: string; filePath: string; line: number; declared?: boolean; bodyKeys?: string[]}>,
  producerBodyKeys?: Map<string, string[]>
): ContractReport {
  const producerMap = new Map<string, RouteDef & {filePath: string}>()
  const producerByPath = new Map<string, Array<RouteDef & {filePath: string}>>()

  for (const r of producerRoutes) {
    const norm = normalizePath(r.path)
    producerMap.set(`${r.method.toUpperCase()} ${norm}`, r)
    const list = producerByPath.get(norm) ?? []
    list.push(r)
    producerByPath.set(norm, list)
  }

  const mismatches: ContractMismatch[] = []
  const matchedRoutes: ContractReport['matchedRoutes'] = []

  for (const exp of consumerExpectations) {
    const method = exp.method.toUpperCase()
    const norm = normalizePath(exp.path)
    const exact = producerMap.get(`${method} ${norm}`)
    if (exact) {
      matchedRoutes.push({
        method,
        path: norm,
        producer: `${exact.filePath}:${exact.line}`,
        consumer: `${exp.filePath}:${exp.line}`
      })
      const expectedKeys = producerBodyKeys?.get(`${method} ${norm}`)
      if (expectedKeys?.length && exp.bodyKeys?.length) {
        const missing = expectedKeys.filter(k => !exp.bodyKeys!.includes(k))
        const unexpected = exp.bodyKeys.filter(k => !expectedKeys.includes(k))
        if (missing.length > 0 && unexpected.length > 0) {
          mismatches.push({
            severity: 'breaking',
            kind: 'field-change',
            declared: Boolean(exp.declared),
            producerLocation: `${exact.filePath}:${exact.line}`,
            consumerLocation: `${exp.filePath}:${exp.line}`,
            route: norm,
            method,
            detail: `Request payload mismatch on \`${method} ${norm}\`: consumer sends ${unexpected.map(k => `\`${k}\``).join(', ')} while producer expects ${missing.map(k => `\`${k}\``).join(', ')}.`,
            recommendation: `Align request body key(s) between consumer and producer or accept both during migration.`
          })
        }
      }
      continue
    }
    const samePath = producerByPath.get(norm)
    if (samePath && samePath.length > 0) {
      mismatches.push({
        severity: 'breaking',
        kind: 'method-mismatch',
        declared: Boolean(exp.declared),
        producerLocation: `${samePath[0].filePath}:${samePath[0].line}`,
        consumerLocation: `${exp.filePath}:${exp.line}`,
        route: norm,
        method,
        detail: `Consumer calls \`${method} ${norm}\`, but producer exposes ${samePath.map(s => `\`${s.method}\``).join(', ')}.`,
        recommendation: `Align HTTP method or keep a backward-compatible \`${method}\` alias during migration.`
      })
    } else {
      mismatches.push({
        severity: 'breaking',
        kind: 'missing-endpoint',
        declared: Boolean(exp.declared),
        consumerLocation: `${exp.filePath}:${exp.line}`,
        route: norm,
        method,
        detail: `Consumer expects \`${method} ${norm}\` which was not found in indexed producer routes.`,
        recommendation: 'Verify route path / BFF prefix, or restore backward-compatible endpoint before removing.'
      })
    }
  }

  const generatedTests = [
    ...matchedRoutes.slice(0, 10).map(item => ({method: item.method, route: item.path})),
    ...mismatches.slice(0, 10).map(item => ({method: item.method, route: item.route}))
  ].map(item =>
    `it('contract: ${item.method} ${item.route}', async () => { /* Assert HTTP status, auth gate, and JSON response keys */ });`
  )

  const hasBreaking = mismatches.some(m => m.severity === 'breaking')
  const rolloutPlan = hasBreaking
    ? [
        '1. Expand producer contract additively (keep existing route/method/fields alongside new shape).',
        '2. Update consumer BFF allowlist and client calls to adopt the new contract.',
        '3. Run contract tests and isolated verification across producer and consumer.',
        '4. Remove deprecated producer fields only after consumer rollout is confirmed.'
      ]
    : ['No breaking route mismatches detected; deploy producer first, then consumer.']

  return {
    status: !producerRoutes.length && !consumerExpectations.length
      ? 'incomplete'
      : hasBreaking
        ? 'breaking'
        : mismatches.length
          ? 'warning'
          : 'compatible',
    mismatches,
    matchedRoutes,
    generatedTests,
    rolloutPlan
  }
}

/**
 * Extracts consumer API route references from indexed entries (heuristic from routes & calls).
 */
export function extractRoutesFromIndex(entries: IndexedFileEntry[]): Array<RouteDef & {filePath: string}> {
  return entries.flatMap(e => e.routes.map(r => ({...r, filePath: e.filePath})))
}

const HTTP_CALL_RE = /\b(?:fetch|axios(?:\.(get|post|put|patch|delete|head|options))?|request|client\.(get|post|put|patch|delete)|api\.(get|post|put|patch|delete))\s*\(\s*['"`]((?:\/[A-Za-z0-9_.:{}/$-]+)|https?:\/\/[^'"`\s]+)['"`]/gi

/**
 * Extracts outbound HTTP endpoint calls from PR diff patches (for consumer repos
 * like client SDKs / BFFs that call a producer API without declaring Express routes).
 */
export function extractConsumerCallsFromPatches(
  files: Array<{filename: string; patch?: string}>,
  repoLabel?: string
): Array<{method: string; path: string; filePath: string; line: number; declared?: boolean; bodyKeys?: string[]}> {
  const results: Array<{method: string; path: string; filePath: string; line: number; declared?: boolean; bodyKeys?: string[]}> = []
  const seen = new Set<string>()
  const extractJsonBodyKeys = (snippet: string): string[] => {
    const m = snippet.match(/(?:body\s*:\s*JSON\.stringify\s*\(\s*\{([^}]*)\}|(?:data|body)\s*:\s*\{([^}]*)\}|,\s*\{([^}]*)\}\s*\))/)
    const rawBody = m ? (m[1] || m[2] || m[3] || '') : ''
    if (!rawBody) return []
    const keys: string[] = []
    for (const km of rawBody.matchAll(/(?:^|,)\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*(?::|,|$)/g)) {
      if (km[1] && !['method', 'headers', 'credentials', 'signal', 'cache'].includes(km[1])) {
        keys.push(km[1])
      }
    }
    return Array.from(new Set(keys))
  }
  for (const file of files) {
    if (!file.patch) continue
    const lines = file.patch.split(/\r?\n/)
    let currentLine = 0
    for (let li = 0; li < lines.length; li++) {
      const raw = lines[li]
      const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      if (hunk) {
        currentLine = Number(hunk[1]) - 1
        continue
      }
      if (raw.startsWith('-') && !raw.startsWith('---')) continue
      currentLine++
      if (raw.startsWith('+++')) continue
      const lineText = raw.startsWith('+') ? raw.slice(1) : raw
      HTTP_CALL_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = HTTP_CALL_RE.exec(lineText)) !== null) {
        const windowText = lines
          .slice(li, Math.min(lines.length, li + 8))
          .filter(l => !l.startsWith('-') && !l.startsWith('@@'))
          .map(l => (l.startsWith('+') || l.startsWith(' ') ? l.slice(1) : l))
          .join(' ')
        let method = (m[1] || m[2] || m[3] || '').toUpperCase()
        if (!method) {
          const methodHint = windowText.match(/method\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)['"`]/i)
          method = methodHint ? methodHint[1].toUpperCase() : 'GET'
        }
        let targetPath = m[4]
        try {
          if (/^https?:\/\//i.test(targetPath)) targetPath = new URL(targetPath).pathname
        } catch {
          continue
        }
        targetPath = targetPath
          .replace(/\$\{[^}]+\}/g, ':param')
          .replace(/\?.*$/, '')
        if (!targetPath.startsWith('/') || targetPath === '/') continue
        const bodyKeys = ['POST', 'PUT', 'PATCH'].includes(method) ? extractJsonBodyKeys(windowText) : []
        const label = repoLabel ? `${repoLabel}:${file.filename}` : file.filename
        const key = `${method} ${targetPath} ${label}:${currentLine}`
        if (seen.has(key)) continue
        seen.add(key)
        results.push({
          method,
          path: targetPath,
          filePath: label,
          line: Math.max(1, currentLine),
          declared: false,
          ...(bodyKeys.length ? {bodyKeys} : {})
        })
      }
    }
  }
  return results.slice(0, 60)
}

/**
 * Extracts meaningful impact tokens from changed PR files, priority-ranked so
 * modified HTTP routes, SQL tables, and API/service stems are NEVER crowded out
 * by boilerplate imports (`__future__`, `typing`, `fmt`) or numbered decoy
 * functions (`formatSection01..09`).
 */
export function extractImpactTargetsFromPrFiles(
  files: Array<{filename: string; patch?: string; status?: string}>,
  maxTargets = 40
): string[] {
  const stop = new Set([
    'src', 'app', 'lib', 'dist', 'test', 'tests', 'index', 'main', 'server',
    'util', 'utils', 'helper', 'helpers', 'types', 'type', 'config', 'route',
    'routes', 'service', 'services', 'const', 'function', 'return', 'export',
    'import', 'default', 'async', 'await', 'string', 'number', 'boolean', 'null',
    'true', 'false', 'undefined', 'class', 'interface', 'data', 'item', 'items',
    'value', 'result', 'error', 'response', 'request', 'handler', 'module', 'exports',
    // Language keywords (prevent Go/Rust/Python/JS keywords from becoming impact targets)
    'func', 'def', 'var', 'let', 'struct', 'impl', 'pub', 'mut', 'ref', 'self',
    'this', 'else', 'elif', 'for', 'while', 'switch', 'case', 'break', 'continue',
    'defer', 'chan', 'select', 'range', 'package', 'from', 'pass', 'none', 'nil',
    'void', 'bool', 'int', 'int64', 'int32', 'uint', 'uint64', 'float', 'float64',
    'byte', 'rune', 'make', 'new', 'len', 'cap', 'append', 'delete',
    // SQL prose words that can appear in comments or DDL clauses
    'without', 'with', 'enabling', 'enabled', 'disabled', 'using', 'check',
    'public', 'private', 'table', 'tables', 'column', 'columns', 'index',
    'policy', 'policies', 'schema', 'exists', 'only', 'cascade', 'restrict',
    // Boilerplate stdlib / language tokens
    'future', 'typing', 'annotations', 'fmt', 'http', 'path', 'json', 'sys', 'os',
    'time', 'math', 'sync', 'context', 'errors', 'strings', 'bytes', 'io', 'net',
    'std', 'core', 'collections', 'itertools', 'functools', 'dataclasses', 'enum',
    'logging', 'logger', 'log', 're', 'abc', 'copy', 'datetime', 'decimal', 'uuid'
  ])
  const isNoisy = (raw: string): boolean => {
    if (!raw || raw.startsWith('__') || raw.length < 3) return true
    if (stop.has(raw)) return true
    // Filter numbered decoy/generated helpers like renderline01, policyrule07, matches_02, formatsection01
    if (/(?:section|part|step|item|chunk|batch|helper|handler|mock|decoy|stub|fixture|line|rule|match|matches|row|entry|case|field|check|render|format)[a-z]*[_-]?\d{2,}$/i.test(raw)) {
      return true
    }
    if (/[_-]\d{2,}$/.test(raw) || /^[a-z]{4,}\d{2,}$/i.test(raw)) {
      return true
    }
    return false
  }
  const normalize = (raw: string): string =>
    raw.toLowerCase().replace(/[^a-z0-9_/-]/g, '').replace(/^_+|_+$/g, '').trim()

  const tier1ModifiedRoutes = new Set<string>()
  const tier2AddedRoutes = new Set<string>()
  const tier3Tables = new Set<string>()
  const tier4ModifiedApiStems = new Set<string>()
  const tier5AddedApiStems = new Set<string>()
  const tier6ModifiedSymbols = new Set<string>()
  const tier7AddedSymbols = new Set<string>()

  const add = (bucket: Set<string>, raw: string) => {
    const clean = normalize(raw)
    if (!isNoisy(clean)) bucket.add(clean)
  }

  for (const f of files) {
    const isAdded = f.status === 'added'
    const lowerPath = f.filename.toLowerCase()
    const isSqlFile = lowerPath.endsWith('.sql')
    const base = (f.filename.split('/').pop() || '').replace(/\.[^.]+$/, '')
    const isApiLikeFile =
      /(?:^|\/)(?:api|routes?|controllers?|endpoints?|clients?|contracts?|billing|orders?|refunds?|payments?|catalog|products?)/i.test(
        lowerPath
      )
    if (isApiLikeFile) {
      const targetStemBucket = isAdded ? tier5AddedApiStems : tier4ModifiedApiStems
      if (/api/i.test(base)) targetStemBucket.add('api')
      for (const part of base.split(/[._-]+/)) add(targetStemBucket, part)
    }

    if (!f.patch) continue
    let inSqlBlockComment = false
    for (const raw of f.patch.split(/\r?\n/)) {
      if (!raw.startsWith('+') && !raw.startsWith('-')) continue
      if (raw.startsWith('+++') || raw.startsWith('---')) continue
      let line = raw.slice(1)
      if (isSqlFile) {
        if (inSqlBlockComment) {
          const endIdx = line.indexOf('*/')
          if (endIdx === -1) continue
          line = line.slice(endIdx + 2)
          inSqlBlockComment = false
        }
        line = line.replace(/\/\*[\s\S]*?\*\//g, '')
        const openIdx = line.indexOf('/*')
        if (openIdx !== -1) {
          line = line.slice(0, openIdx)
          inSqlBlockComment = true
        }
        line = line.replace(/--.*$/, '')
        if (!line.trim()) continue
      }
      // Tier 1 / 2: Route path segments (modified existing files strictly beat added files)
      const routeMatches = line.matchAll(/['"`](\/[a-zA-Z0-9_/:{}-]{2,})['"`]/g)
      for (const rm of routeMatches) {
        const routePath = rm[1]
        if (/^\/(?:tmp|var|usr|etc|bin|dev|proc)\//i.test(routePath)) continue
        for (const seg of routePath.split('/')) {
          if (seg && !seg.startsWith(':') && !seg.startsWith('{') && seg !== 'api') {
            add(isAdded ? tier2AddedRoutes : tier1ModifiedRoutes, seg)
          }
        }
      }
      // Also capture changed JSON response keys on API/route lines
      const jsonSend = line.match(/\b(?:send\s*\([^,]+,\s*\{([^}]*)\}|res\.status\s*\([^)]+\)\.json\s*\(\s*\{([^}]*)\})/)
      if (jsonSend) {
        const body = jsonSend[1] || jsonSend[2] || ''
        for (const km of body.matchAll(/(?:^|,)\s*([A-Za-z_][A-Za-z0-9_]{4,})\s*(?::|,|$)/g)) {
          add(isAdded ? tier2AddedRoutes : tier1ModifiedRoutes, km[1])
        }
      }
      // Tier 3: SQL tables (comment-stripped)
      const tbl = line.match(
        /\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|FROM|INTO|UPDATE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:public\.)?([A-Za-z_][A-Za-z0-9_]{2,})/i
      )
      if (tbl) add(tier3Tables, tbl[1])
      // Tier 6 / 7: Declared functions / classes (modified strictly beat newly added boilerplate)
      const fn = line.match(/\b(?:function|def|func|class|fn)\s+([A-Za-z_][A-Za-z0-9_]{2,})/)
      if (fn && !fn[1].startsWith('__')) {
        add(isAdded ? tier7AddedSymbols : tier6ModifiedSymbols, fn[1])
      }
    }
  }

  // Merge strictly by priority so modified routes & tables ALWAYS survive the cap
  const merged = new Set<string>()
  for (const bucket of [
    tier1ModifiedRoutes,
    tier4ModifiedApiStems,
    tier2AddedRoutes,
    tier3Tables,
    tier5AddedApiStems,
    tier6ModifiedSymbols,
    tier7AddedSymbols
  ]) {
    for (const tok of bucket) {
      merged.add(tok)
      if (merged.size >= maxTargets) return Array.from(merged)
    }
  }
  return Array.from(merged)
}

/**
 * Diffs HTTP response status codes (including ternary expressions like
 * `cond ? 200 : 201`) and top-level JSON object keys (treating `key: undefined`
 * as removed) for matched routes inside PR diff patches.
 *
 * When `indexedRoutes` is supplied, uses exact indexed line positions to
 * attribute mid-handler hunks accurately instead of leaking a prior hunk's route.
 */
export function extractRouteResponseChangesFromPatches(
  files: Array<{filename: string; patch?: string}>,
  indexedRoutes?: Array<RouteDef & {filePath: string}>
): ContractMismatch[] {
  const ROUTE_DECL = /\b(?:router|app)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`]([^'"`]+)['"`]/i
  const SEND_EXPR = /\b(?:send\s*\(\s*([^,{]+?)\s*,\s*\{([^}]*)\}|res\.status\s*\(\s*([^)]+?)\s*\)\.json\s*\(\s*\{([^}]*)\})/i
  const parseStatuses = (expr: string): number[] => {
    const nums = Array.from(expr.matchAll(/\b([1-5]\d{2})\b/g)).map(m => Number(m[1]))
    return Array.from(new Set(nums)).sort((a, b) => a - b)
  }
  const extractKeys = (objBody: string): {active: string[]; undefinedKeys: string[]} => {
    const active: string[] = []
    const undefinedKeys: string[] = []
    for (const part of objBody.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const km = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*(.*))?$/)
      if (!km) continue
      const key = km[1]
      const val = (km[2] || '').trim()
      if (/^undefined\b/.test(val)) {
        undefinedKeys.push(key)
      } else {
        active.push(key)
      }
    }
    return {active: Array.from(new Set(active)), undefinedKeys: Array.from(new Set(undefinedKeys))}
  }

  const routesByFile = new Map<string, Array<RouteDef & {filePath: string}>>()
  if (indexedRoutes?.length) {
    for (const r of indexedRoutes) {
      const normFile = r.filePath.replace(/\\/g, '/')
      const list = routesByFile.get(normFile) ?? []
      list.push(r)
      routesByFile.set(normFile, list)
    }
    for (const list of routesByFile.values()) {
      list.sort((a, b) => a.line - b.line)
    }
  }

  const findIndexedRouteAtLine = (filename: string, lineNum: number) => {
    const list = routesByFile.get(filename.replace(/\\/g, '/'))
    if (!list || !list.length || lineNum <= 0) return null
    let best: (RouteDef & {filePath: string}) | null = null
    for (const r of list) {
      if (r.line <= lineNum) best = r
      else break
    }
    return best
  }

  const mismatches: ContractMismatch[] = []
  for (const f of files) {
    if (!f.patch) continue
    const fileHasIndex = routesByFile.has(f.filename.replace(/\\/g, '/'))
    let currentMethod = ''
    let currentPath = ''
    let newLine = 0
    let oldLine = 0
    let hunkHeaderRoute: {method: string; path: string} | null = null
    const baseByRoute = new Map<string, {method: string; path: string; statuses: number[]; keys: string[]}>()
    const headByRoute = new Map<string, {method: string; path: string; statuses: number[]; keys: string[]; undefinedKeys: string[]}>()

    for (const raw of f.patch.split(/\r?\n/)) {
      if (raw.startsWith('+++') || raw.startsWith('---')) continue
      if (raw.startsWith('@@')) {
        // NEVER carry route state across separate hunks (prevents wrong attribution)
        currentMethod = ''
        currentPath = ''
        hunkHeaderRoute = null
        const hunkPos = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
        oldLine = hunkPos ? Number(hunkPos[1]) - 1 : 0
        newLine = hunkPos ? Number(hunkPos[2]) - 1 : 0
        const hm = raw.match(ROUTE_DECL)
        if (hm) {
          hunkHeaderRoute = {method: hm[1].toUpperCase(), path: normalizePath(hm[2])}
        }
        continue
      }
      const prefix = raw[0]
      const text = prefix === '+' || prefix === '-' || prefix === ' ' ? raw.slice(1) : raw
      if (prefix === '-') oldLine++
      else if (prefix === '+') newLine++
      else {
        oldLine++
        newLine++
      }

      const rm = text.match(ROUTE_DECL)
      if (rm) {
        currentMethod = rm[1].toUpperCase()
        currentPath = normalizePath(rm[2])
      }
      if (!currentMethod || !currentPath) {
        // Prefer indexed route positions over potentially stale git @@ context
        const lookupLine = prefix === '-' ? oldLine : newLine
        const indexedHit = fileHasIndex ? findIndexedRouteAtLine(f.filename, lookupLine) : null
        if (indexedHit) {
          currentMethod = indexedHit.method.toUpperCase()
          currentPath = normalizePath(indexedHit.path)
        } else if (hunkHeaderRoute) {
          currentMethod = hunkHeaderRoute.method
          currentPath = hunkHeaderRoute.path
        }
      }
      if (!currentMethod || !currentPath) continue

      const sm = text.match(SEND_EXPR)
      if (!sm) continue
      const statuses = parseStatuses(sm[1] || sm[3] || '')
      if (statuses.length === 0) continue
      const {active, undefinedKeys} = extractKeys(sm[2] || sm[4] || '')
      const routeKey = `${currentMethod} ${currentPath}`
      if (prefix === '-') {
        baseByRoute.set(routeKey, {method: currentMethod, path: currentPath, statuses, keys: active})
      } else if (prefix === '+') {
        headByRoute.set(routeKey, {method: currentMethod, path: currentPath, statuses, keys: active, undefinedKeys})
      }
    }

    for (const [routeKey, base] of baseByRoute.entries()) {
      const head = headByRoute.get(routeKey)
      if (!head) continue
      const baseLabel = base.statuses.join('/')
      const headLabel = head.statuses.join('/')
      if (baseLabel !== headLabel) {
        mismatches.push({
          severity: 'breaking',
          kind: 'field-change',
          declared: false,
          producerLocation: f.filename,
          route: base.path,
          method: base.method,
          detail: `Route \`${base.method} ${base.path}\` changed HTTP status from \`${baseLabel}\` to \`${headLabel}\`.`,
          recommendation: `Confirm consumers handle status \`${headLabel}\` or keep returning \`${baseLabel}\`.`
        })
      }
      const removedKeys = base.keys.filter(
        k => !head.keys.includes(k) || head.undefinedKeys.includes(k)
      )
      const addedKeys = head.keys.filter(k => !base.keys.includes(k))
      if (removedKeys.length > 0) {
        const undefSet = new Set(head.undefinedKeys)
        const explicitlyUndef = removedKeys.filter(k => undefSet.has(k))
        const hintParts: string[] = []
        if (addedKeys.length > 0) {
          hintParts.push(`possible rename to ${addedKeys.map(k => `\`${k}\``).join(', ')}`)
        }
        if (explicitlyUndef.length > 0) {
          hintParts.push(`${explicitlyUndef.map(k => `\`${k}\``).join(', ')} set to \`undefined\``)
        }
        const renameHint = hintParts.length > 0 ? ` (${hintParts.join('; ')})` : ''
        mismatches.push({
          severity: 'breaking',
          kind: 'field-change',
          declared: false,
          producerLocation: f.filename,
          route: base.path,
          method: base.method,
          detail: `Route \`${base.method} ${base.path}\` removed response key(s) ${removedKeys.map(k => `\`${k}\``).join(', ')}${renameHint}.`,
          recommendation: `Keep the previous key(s) alongside the new shape during consumer migration (expand-and-contract).`
        })
      }
    }
  }
  return mismatches
}
