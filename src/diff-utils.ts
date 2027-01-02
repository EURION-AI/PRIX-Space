/**
 * PRIX Diff Utilities
 *
 * Line-annotated unified diff formatting and risk-weighted token-budget
 * hunk packing for accurate line-number references and lower token usage.
 */

import {normalizeNewlines} from './boundary-utils'

export interface AnnotatedHunk {
  header: string
  oldStart: number
  newStart: number
  lines: string[]
  addedLines: number[]
  removedLines: number[]
}

export interface FileDiffInput {
  filename: string
  patch: string
  changes?: number
}

export interface PackedDiffResult {
  included: Array<FileDiffInput & {annotated: string; riskScore: number; estimatedTokens: number}>
  omitted: string[]
  totalEstimatedTokens: number
}

/**
 * Rough, zero-dependency token estimator (~2.65 chars per token for line-numbered
 * code diffs; conservative even on dense ASM/Clojure/Erlang/YAML syntax so
 * multi-chunk batch packing avoids overflowing model/tier budgets).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 2.65)
}

/**
 * Convert a unified diff patch into explicit line-numbered format so the LLM
 * never has to mentally count hunk offsets.
 *
 * Example output:
 *   @@ -10,3 +10,4 @@
 *     10: const a = 1
 *    -11: const b = 2
 *    +11: const b = getVal()
 *    +12: if (!b) throw new Error('missing')
 */
export function annotateDiffWithLineNumbers(patch: string): string {
  if (!patch) return ''
  const rawLines = normalizeNewlines(patch).split('\n')
  const out: string[] = []
  let oldLine = 0
  let newLine = 0

  for (const line of rawLines) {
    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/)
    if (hunkMatch) {
      oldLine = parseInt(hunkMatch[1], 10)
      newLine = parseInt(hunkMatch[2], 10)
      out.push(line)
      continue
    }

    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
      out.push(line)
      continue
    }

    if (line.startsWith('+')) {
      out.push(`+${newLine}: ${line.slice(1)}`)
      newLine++
    } else if (line.startsWith('-')) {
      out.push(`-${oldLine}: ${line.slice(1)}`)
      oldLine++
    } else if (line.startsWith('\\')) {
      out.push(line)
    } else {
      const content = line.startsWith(' ') ? line.slice(1) : line
      out.push(` ${newLine}: ${content}`)
      oldLine++
      newLine++
    }
  }

  return out.join('\n')
}

/**
 * Parse a unified diff into structured hunks with exact added/removed line numbers.
 */
export function parseHunks(patch: string): AnnotatedHunk[] {
  if (!patch) return []
  const hunks: AnnotatedHunk[] = []
  const lines = normalizeNewlines(patch).split('\n')
  let current: AnnotatedHunk | null = null
  let oldLine = 0
  let newLine = 0

  for (const line of lines) {
    const match = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/)
    if (match) {
      if (current) hunks.push(current)
      oldLine = parseInt(match[1], 10)
      newLine = parseInt(match[2], 10)
      current = {
        header: line,
        oldStart: oldLine,
        newStart: newLine,
        lines: [line],
        addedLines: [],
        removedLines: []
      }
      continue
    }

    if (!current) continue
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
      current.lines.push(line)
      continue
    }
    current.lines.push(line)

    if (line.startsWith('+')) {
      current.addedLines.push(newLine)
      newLine++
    } else if (line.startsWith('-')) {
      current.removedLines.push(oldLine)
      oldLine++
    } else if (!line.startsWith('\\')) {
      oldLine++
      newLine++
    }
  }

  if (current) hunks.push(current)
  return hunks
}

export interface LineSnapResult {
  startLine: number
  endLine: number
  snapped: boolean
  evidenceMissing: boolean
}

/**
 * Deterministically snaps an LLM-estimated line range to the exact matching
 * `+`/context line inside a unified diff using the verbatim `evidence` snippet
 * (or a distinctive backticked expression from title/description as fallback).
 *
 * When `evidence` is provided (>= 8 chars) and appears nowhere in the diff at
 * all, marks `evidenceMissing: true` so callers can downgrade confidence.
 */
export function snapLineToDiffEvidence(
  patch: string,
  estimatedStart: number,
  estimatedEnd: number,
  evidence?: string,
  fallbackText?: string,
  maxDrift = 15
): LineSnapResult {
  const unchanged: LineSnapResult = {
    startLine: estimatedStart,
    endLine: estimatedEnd,
    snapped: false,
    evidenceMissing: false
  }
  if (!patch) return unchanged

  const norm = (s: string) =>
    s
      .replace(/^[+-]?\s*\d+:\s*/, '')
      .replace(/^[+ ]/, '')
      .replace(/\s+/g, ' ')
      .trim()

  const entries: Array<{lineNum: number; text: string; isAdded: boolean}> = []
  let newLine = 0
  for (const raw of normalizeNewlines(patch).split('\n')) {
    const hunkMatch = raw.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/)
    if (hunkMatch) {
      newLine = parseInt(hunkMatch[1], 10)
      continue
    }
    if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff ') || raw.startsWith('\\')) {
      continue
    }
    if (raw.startsWith('-')) continue
    const isAdded = raw.startsWith('+')
    const cleaned = norm(raw)
    if (cleaned) entries.push({lineNum: newLine, text: cleaned, isAdded})
    newLine++
  }
  if (entries.length === 0) return unchanged

  const pickBest = (matches: Array<{lineNum: number; text: string; isAdded: boolean}>) => {
    const nearby = matches.filter(m => Math.abs(m.lineNum - estimatedStart) <= maxDrift)
    const pool = nearby
    if (pool.length === 0) return null
    pool.sort((a, b) => {
      const da = Math.abs(a.lineNum - estimatedStart)
      const db = Math.abs(b.lineNum - estimatedStart)
      if (da !== db) return da - db
      return Number(b.isAdded) - Number(a.isAdded)
    })
    return pool[0]
  }

  const rawEvidence = evidence ? norm(evidence) : ''
  if (rawEvidence.length >= 6) {
    const allMatches = entries.filter(
      e => e.text === rawEvidence || e.text.includes(rawEvidence)
    )
    if (allMatches.length > 0) {
      const best = pickBest(allMatches)
      if (best) {
        const span = Math.max(0, estimatedEnd - estimatedStart)
        const snapped = best.lineNum !== estimatedStart
        return {
          startLine: best.lineNum,
          endLine: span > 0 && span <= 4 ? best.lineNum + span : best.lineNum,
          snapped,
          evidenceMissing: false
        }
      }
      // Match exists outside maxDrift: do not jump blindly across functions
      return unchanged
    }
    // Check partial normalized match (ignore quotes/semicolons) before flagging missing
    const loose = (s: string) => s.replace(/['"`;,]/g, '').trim()
    const looseEv = loose(rawEvidence)
    const looseMatches = looseEv.length >= 8 ? entries.filter(e => loose(e.text).includes(looseEv)) : []
    if (looseMatches.length > 0) {
      const best = pickBest(looseMatches)
      if (best) {
        return {
          startLine: best.lineNum,
          endLine: best.lineNum,
          snapped: best.lineNum !== estimatedStart,
          evidenceMissing: false
        }
      }
      return unchanged
    }
    return {
      startLine: estimatedStart,
      endLine: estimatedEnd,
      snapped: false,
      evidenceMissing: rawEvidence.length >= 8
    }
  }

  // Fallback: snap using distinctive backticked call/identifier inside fallbackText
  if (fallbackText) {
    const tokens = Array.from(fallbackText.matchAll(/`([^`\n]{6,80})`/g))
      .map(m => norm(m[1]))
      .filter(t => /[().=><:[\]]/.test(t) || /^[A-Za-z_][A-Za-z0-9_]{5,}$/.test(t))
    for (const tok of tokens) {
      const nearbyMatches = entries.filter(
        e => Math.abs(e.lineNum - estimatedStart) <= maxDrift && e.text.includes(tok)
      )
      if (nearbyMatches.length === 1) {
        const target = nearbyMatches[0]
        return {
          startLine: target.lineNum,
          endLine: target.lineNum,
          snapped: target.lineNum !== estimatedStart,
          evidenceMissing: false
        }
      }
    }
  }

  return unchanged
}

/**
 * Heuristic risk score for prioritizing which files receive LLM token budget first.
 */
export function scoreFileRisk(filename: string, patch: string): number {
  const lower = filename.toLowerCase()
  const lowerPatch = patch.toLowerCase()
  let score = 10

  // High-risk paths
  if (/(auth|security|crypto|token|secret|permission|rbac|oauth|jwt)/.test(lower)) score += 45
  if (/(api|route|controller|handler|webhook|middleware|server)/.test(lower)) score += 30
  if (/(db|database|sql|query|migration|schema|model|repository)/.test(lower)) score += 30
  if (/(payment|billing|stripe|checkout|eligibility|quota)/.test(lower)) score += 35

  // Lower-risk paths
  if (/(test|spec|__tests__|mock|fixture)/.test(lower)) score -= 12
  if (/\.(md|txt|json|css|scss|svg|png|lock)$/i.test(lower)) score -= 20

  // High-risk diff content signals
  if (/(eval\(|exec\(|spawn\(|dangerouslysetinnerhtml|innerhtml|sql|select\s+.*\$\{)/.test(lowerPatch)) {
    score += 35
  }
  if (/(async|await|promise|mutex|lock|transaction|rollback|begin)/.test(lowerPatch)) {
    score += 15
  }
  if (/(password|api_key|private_key|bearer|authorization)/.test(lowerPatch)) {
    score += 25
  }

  return Math.max(0, score)
}

/**
 * Pack the highest-risk file diffs inside a hard token budget, annotating every
 * line with exact old/new line numbers.
 */
export function packDiffsWithinBudget(
  files: FileDiffInput[],
  maxBudgetTokens: number
): PackedDiffResult {
  const scored = files
    .filter(f => f.patch && f.patch.trim().length > 0)
    .map(f => {
      const annotated = annotateDiffWithLineNumbers(f.patch)
      return {
        ...f,
        annotated,
        riskScore: scoreFileRisk(f.filename, f.patch),
        estimatedTokens: estimateTokens(annotated)
      }
    })
    .sort((a, b) => b.riskScore - a.riskScore || a.estimatedTokens - b.estimatedTokens)

  const included: PackedDiffResult['included'] = []
  const omitted: string[] = []
  let totalEstimatedTokens = 0

  for (const item of scored) {
    if (totalEstimatedTokens + item.estimatedTokens <= maxBudgetTokens) {
      included.push(item)
      totalEstimatedTokens += item.estimatedTokens
    } else {
      omitted.push(item.filename)
    }
  }

  return {included, omitted, totalEstimatedTokens}
}

/**
 * Check whether a reported line number actually falls within a changed hunk
 * (with optional padding for surrounding context lines).
 */
export function isLineInDiffHunks(
  line: number,
  patch: string,
  padding: number = 3
): boolean {
  const hunks = parseHunks(patch)
  if (hunks.length === 0) return true

  for (const hunk of hunks) {
    if (hunk.addedLines.length === 0 && hunk.removedLines.length === 0) continue
    const minAdded = hunk.addedLines.length > 0 ? Math.min(...hunk.addedLines) : hunk.newStart
    const maxAdded = hunk.addedLines.length > 0 ? Math.max(...hunk.addedLines) : hunk.newStart
    if (line >= minAdded - padding && line <= maxAdded + padding) {
      return true
    }
  }

  return false
}
