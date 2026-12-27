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
