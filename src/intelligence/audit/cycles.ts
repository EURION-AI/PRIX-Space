import type {IndexedFileEntry} from '../indexer'
import {isInternalImport, moduleStem, normalizeImportStem} from '../paths'

/**
 * Detects circular dependencies across internal relative/crate imports via DFS.
 */
export function detectCircularDependencies(entries: IndexedFileEntry[]): string[][] {
  const byStem = new Map<string, string>()
  for (const e of entries) {
    byStem.set(moduleStem(e.filePath).toLowerCase(), e.filePath)
  }

  const adj = new Map<string, string[]>()
  for (const e of entries) {
    const dir = e.filePath.includes('/') ? e.filePath.slice(0, e.filePath.lastIndexOf('/')) : ''
    const deps: string[] = []
    for (const imp of e.imports) {
      if (!isInternalImport(imp, e.language)) continue
      let candidateStem: string
      if (imp.startsWith('.')) {
        const parts = (dir ? dir + '/' + imp : imp).split('/')
        const resolved: string[] = []
        for (const part of parts) {
          if (!part || part === '.') continue
          if (part === '..') resolved.pop()
          else resolved.push(part)
        }
        candidateStem = moduleStem(resolved.join('/')).toLowerCase()
      } else {
        candidateStem = normalizeImportStem(imp, e.language)
      }
      const target =
        byStem.get(candidateStem) ||
        Array.from(byStem.entries()).find(([stem]) => stem.endsWith('/' + candidateStem))?.[1]
      if (target && target !== e.filePath) deps.push(target)
    }
    adj.set(e.filePath, Array.from(new Set(deps)))
  }

  const state = new Map<string, number>() // 0=unvisited, 1=visiting, 2=done
  const stack: string[] = []
  const cycles: string[][] = []
  const seen = new Set<string>()

  const dfs = (node: string) => {
    state.set(node, 1)
    stack.push(node)
    for (const next of adj.get(node) ?? []) {
      const s = state.get(next) ?? 0
      if (s === 1) {
        const idx = stack.indexOf(next)
        if (idx >= 0) {
          const cycle = stack.slice(idx)
          const key = [...cycle].sort().join('->')
          if (!seen.has(key) && cycles.length < 15) {
            seen.add(key)
            cycles.push([...cycle, next])
          }
        }
      } else if (s === 0) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }

  for (const e of entries) {
    if ((state.get(e.filePath) ?? 0) === 0) dfs(e.filePath)
  }
  return cycles
}
