export type AuditScope = 'full' | 'performance' | 'dependencies' | 'database' | 'architecture'
export type FindingSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical'
export type FindingStatus = 'open' | 'resolved' | 'false-positive' | 'accepted-risk' | 'suppressed'

export interface AuditFindingInput {
  findingKey: string
  severity: FindingSeverity
  confidence: 'low' | 'medium' | 'high'
  category: string
  classification: 'confirmed' | 'hypothetical'
  filePath: string
  startLine: number
  endLine: number
  title: string
  evidence: string
  impact: string
  reproduction?: string
  recommendedFix: string
  verificationMethod: string
  influencedByMemoryIds?: string[]
}

export interface AuditDiffSummary {
  newCount: number
  resolvedCount: number
  unchangedCount: number
  reopenedCount: number
  newKeys: string[]
  resolvedKeys: string[]
  reopenedKeys: string[]
}
