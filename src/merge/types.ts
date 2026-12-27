export const MAX_CONFLICT_FILES = 10
export const MAX_CONFLICT_HUNKS_PER_FILE = 15
export const MAX_FILE_BYTES = 120_000
export const MAX_HUNK_CHARS = 24_000

export type TargetMode = 'head_branch' | 'new_base_pr'
export type ResolutionStrategy = 'keep_ours' | 'keep_theirs' | 'combine' | 'manual_review'
export type ResolutionConfidence = 'high' | 'medium' | 'low'

export interface ConflictHunk {
  index: number
  startLine: number // 0-indexed inclusive in lines[]
  endLine: number // 0-indexed exclusive in lines[]
  ours: string
  ancestor: string | null
  theirs: string
  oursLabel: string
  theirsLabel: string
  contextBefore: string
  contextAfter: string
}

export interface HunkResolution {
  resolvedContent: string
  strategy: ResolutionStrategy
  confidence: ResolutionConfidence
  summary: string
}

export interface ResolvedFileSummary {
  file: string
  hunks: number
  strategies: ResolutionStrategy[]
  lowestConfidence: ResolutionConfidence
  notes: string[]
  sensitive: boolean
}

export interface MergeResolutionResult {
  status: 'completed' | 'needs_manual' | 'failed'
  targetMode: TargetMode
  targetBranch: string
  resolutionBranch?: string
  resolutionPrNumber?: number
  resolutionPrUrl?: string
  files: ResolvedFileSummary[]
  blockedFiles?: Array<{file: string; reason: string}>
  error?: string
}
