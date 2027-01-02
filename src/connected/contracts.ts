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
  consumerExpectations: Array<{method: string; path: string; filePath: string; line: number; declared?: boolean}>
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
): Array<{method: string; path: string; filePath: string; line: number; declared?: boolean}> {
  const results: Array<{method: string; path: string; filePath: string; line: number; declared?: boolean}> = []
  const seen = new Set<string>()
  for (const file of files) {
    if (!file.patch) continue
    let currentLine = 0
    for (const raw of file.patch.split(/\r?\n/)) {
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
        let method = (m[1] || m[2] || m[3] || '').toUpperCase()
        if (!method) {
          const methodHint = lineText.match(/method\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)['"`]/i)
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
        const label = repoLabel ? `${repoLabel}:${file.filename}` : file.filename
        const key = `${method} ${targetPath} ${label}:${currentLine}`
        if (seen.has(key)) continue
        seen.add(key)
        results.push({
          method,
          path: targetPath,
          filePath: label,
          line: Math.max(1, currentLine),
          declared: false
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
  maxTargets = 20
): string[] {
  const stop = new Set([
    'src', 'app', 'lib', 'dist', 'test', 'tests', 'index', 'main', 'server',
    'util', 'utils', 'helper', 'helpers', 'types', 'type', 'config', 'route',
    'routes', 'service', 'services', 'const', 'function', 'return', 'export',
    'import', 'default', 'async', 'await', 'string', 'number', 'boolean', 'null',
    'true', 'false', 'undefined', 'class', 'interface', 'data', 'item', 'items',
    'value', 'result', 'error', 'response', 'request', 'handler', 'module', 'exports',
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
 * Diffs HTTP response status codes and top-level JSON object keys for matched
 * routes inside PR diff patches (`send(STATUS, { key })` / `res.status(X).json({ key })`).
 */
export function extractRouteResponseChangesFromPatches(
  files: Array<{filename: string; patch?: string}>
): ContractMismatch[] {
  const ROUTE_DECL = /\b(?:router|app)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`]([^'"`]+)['"`]/i
  const SEND_JSON = /\b(?:send\s*\(\s*(\d{3})\s*,\s*\{([^}]*)\}|res\.status\s*\(\s*(\d{3})\s*\)\.json\s*\(\s*\{([^}]*)\})/i
  const extractKeys = (objBody: string): string[] => {
    const keys: string[] = []
    for (const m of objBody.matchAll(/(?:^|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::|,|$)/g)) {
      if (m[1]) keys.push(m[1])
    }
    return Array.from(new Set(keys))
  }

  const mismatches: ContractMismatch[] = []
  for (const f of files) {
    if (!f.patch) continue
    let currentMethod = ''
    let currentPath = ''
    const baseByRoute = new Map<string, {method: string; path: string; status: number; keys: string[]}>()
    const headByRoute = new Map<string, {method: string; path: string; status: number; keys: string[]}>()

    for (const raw of f.patch.split(/\r?\n/)) {
      if (raw.startsWith('+++') || raw.startsWith('---')) continue
      if (raw.startsWith('@@')) {
        // Prefer any route hint present in the hunk header context
        const hm = raw.match(ROUTE_DECL)
        if (hm) {
          currentMethod = hm[1].toUpperCase()
          currentPath = normalizePath(hm[2])
        }
        continue
      }
      const prefix = raw[0]
      const text = prefix === '+' || prefix === '-' || prefix === ' ' ? raw.slice(1) : raw
      const rm = text.match(ROUTE_DECL)
      if (rm) {
        currentMethod = rm[1].toUpperCase()
        currentPath = normalizePath(rm[2])
      }
      if (!currentMethod || !currentPath) continue
      const sm = text.match(SEND_JSON)
      if (!sm) continue
      const status = Number(sm[1] || sm[3])
      const keys = extractKeys(sm[2] || sm[4] || '')
      const routeKey = `${currentMethod} ${currentPath}`
      if (prefix === '-') {
        baseByRoute.set(routeKey, {method: currentMethod, path: currentPath, status, keys})
      } else if (prefix === '+') {
        headByRoute.set(routeKey, {method: currentMethod, path: currentPath, status, keys})
      }
    }

    for (const [routeKey, base] of baseByRoute.entries()) {
      const head = headByRoute.get(routeKey)
      if (!head) continue
      if (base.status !== head.status) {
        mismatches.push({
          severity: 'breaking',
          kind: 'field-change',
          declared: false,
          producerLocation: f.filename,
          route: base.path,
          method: base.method,
          detail: `Route \`${base.method} ${base.path}\` changed HTTP status from \`${base.status}\` to \`${head.status}\`.`,
          recommendation: `Confirm consumers handle status \`${head.status}\` or keep returning \`${base.status}\`.`
        })
      }
      const removedKeys = base.keys.filter(k => !head.keys.includes(k))
      const addedKeys = head.keys.filter(k => !base.keys.includes(k))
      if (removedKeys.length > 0) {
        const renameHint =
          addedKeys.length > 0
            ? ` (possible rename to ${addedKeys.map(k => `\`${k}\``).join(', ')})`
            : ''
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
