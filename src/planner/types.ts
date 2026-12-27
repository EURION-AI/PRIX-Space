export type PlanTier = 'free' | 'starter' | 'pro' | 'pro_plus' | 'team'

export interface PlanTierLimits {
  maxPhases: number
  maxFiles: number
  maxChars: number
  maxRetrievalRounds: number
  enableContextExpansion: boolean
  enableAdvancedAnalysis: boolean
}

export interface RepositoryStructure {
  folders: string[]
  files: string[]
  extensions: string[]
  packageJson: any
  frameworkHints: string[]
  rootFiles: string[]
}

export interface RelevantFilePrediction {
  path: string
  confidence: 'high' | 'medium' | 'low'
  reasoning: string
}

export interface FileContent {
  path: string
  content: string
  size: number
}

export interface ImplementationPlan {
  complexity: 'Low' | 'Medium' | 'High'
  estimatedScope: {
    filesAffected: number
    effort: string
    riskLevel: string
  }
  understanding: string
  relevantAreas: string[]
  phases: PlanPhase[]
  testingChecklist: string[]
  aiPrompts: string[]
  rawMarkdown?: string
}

export interface PlanPhase {
  title: string
  purpose: string
  tasks: string[]
  risks: string[]
}

export interface PlanningMetrics {
  filesRetrieved: number
  tokenEstimate: number
  retrievalRounds: number
  executionDuration: number
  tier: PlanTier
}

export interface FileSummary {
  path: string
  summary: string
  symbols: string[]
  estimatedLines: number
  semanticRole?: string
  dependencies?: string[]
  uiElements?: string[]
  dataFlow?: string[]
}

export type IssueMode =
  | 'ui'
  | 'backend'
  | 'performance'
  | 'security'
  | 'general'

export interface PlanOptions {
  tier: PlanTier
  owner: string
  repo: string
  ref: string
  issueNumber: number
  issueTitle: string
  issueBody: string
}

export const TIER_LIMITS: Record<PlanTier, PlanTierLimits> = {
  free: {
    maxPhases: 1,
    maxFiles: 5,
    maxChars: 30000,
    maxRetrievalRounds: 1,
    enableContextExpansion: false,
    enableAdvancedAnalysis: false
  },
  starter: {
    maxPhases: 2,
    maxFiles: 10,
    maxChars: 75000,
    maxRetrievalRounds: 2,
    enableContextExpansion: true,
    enableAdvancedAnalysis: false
  },
  pro: {
    maxPhases: 5,
    maxFiles: 15,
    maxChars: 100000,
    maxRetrievalRounds: 3,
    enableContextExpansion: true,
    enableAdvancedAnalysis: true
  },
  get pro_plus() {
    return this.pro
  },
  get team() {
    return this.pro
  }
}

export const TOKEN_BUDGET = {
  MAX_CONTEXT_TOKENS: 3500,
  MAX_RETRIEVED_FILES: 5,
  MAX_FILE_CHARS: 2000,
  MAX_SNIPPET_LINES: 80,
  MAX_RETRIES: 1,
  MAX_SUMMARY_CHARS: 300,
  MAX_SYMBOLS_PER_FILE: 10,
  MAX_EXPANDED_TOKENS: 5000,
  MAX_EXPANSION_DEPTH: 1,
  CACHE_TTL_MS: 60 * 60 * 1000,
  MAX_OUTPUT_TOKENS: 1800
} as const
