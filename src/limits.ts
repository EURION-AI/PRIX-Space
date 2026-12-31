export class TokenLimits {
  maxTokens: number
  requestTokens: number
  responseTokens: number
  knowledgeCutOff: string

  constructor(model = process.env.OPENROUTER_MODEL || 'openrouter/free') {
    this.knowledgeCutOff = '2023-12-01'

    // Default for modern large context models (8k ceiling gives reasoning calls headroom
    // while normal non-reasoning completions remain capped at 4k in bot.ts).
    this.maxTokens = 128000
    this.responseTokens = readIntEnv('OPENROUTER_MAX_RESPONSE_TOKENS', 8000, 1000)

    if (model.includes('kimi-k2')) {
      this.maxTokens = 256000
    } else if (model.includes('llama-3.3')) {
      // Models with strict TPM limits
      // We must cap the context to avoid 'Request too large' 413 errors
      this.maxTokens = 12000
      this.responseTokens = 3000 // Leave more room for input
    } else if (model.includes('qwen') || model.includes('llama-4')) {
      this.maxTokens = 128000
    } else if (model.includes('gpt-oss-120b')) {
      this.maxTokens = 128000
    } else if (model.includes('3.2-11b')) {
      this.maxTokens = 128000
    } else if (
      model.includes('llama3') ||
      model.includes('llama-3') ||
      model.includes('mixtral')
    ) {
      this.maxTokens = 128000
    }

    // Provide some margin
    this.requestTokens = this.maxTokens - this.responseTokens - 500

    // Ensure requestTokens is never negative
    if (this.requestTokens < 1000) {
      this.requestTokens = 1000
    }
  }

  string(): string {
    return `max_tokens=${this.maxTokens}, request_tokens=${this.requestTokens}, response_tokens=${this.responseTokens}`
  }
}

export interface ReviewTierLimits {
  isFreeTier: boolean
  /** Max total changed lines allowed on a PR (before hard skip). */
  maxLinesFree: number
  maxLinesStarter: number
  maxLinesProSoft: number
  maxLinesHardCap: number
  /** Max files reviewed per PR after filtering (0 = unlimited). */
  maxFiles: number
  /** Max chars per single unified diff hunk before boundary-aware splitting. */
  hunkMaxChars: number
  /** Max input tokens allowed per LLM review batch. */
  maxBatchTokens: number
  /** Max LLM review batch calls per PR (0 = unlimited). */
  maxBatches: number
  /** Max LLM review batches spent on a single file on Free so huge files don't starve small high-risk files (0 = unlimited). */
  maxBatchesPerFile: number
  /** Per-PR concurrent AI review calls on Free (0 = use global concurrency). */
  concurrency: number
}

function readIntEnv(name: string, fallback: number, min = 0): number {
  const raw = process.env[name]
  if (raw == null || raw.trim() === '') return fallback
  const parsed = parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed < min) return fallback
  return parsed
}

/**
 * Env-driven review diff/chunk/batch/concurrency limits.
 * Defaults preserve Paid throughput while keeping Free-tier :free calls reliable.
 */
export function getReviewTierLimits(plan?: string | null): ReviewTierLimits {
  const isFreeTier = (plan || '').trim().toLowerCase() === 'free'
  return {
    isFreeTier,
    maxLinesFree: readIntEnv('PRIX_FREE_MAX_LINES', 1000, 1),
    maxLinesStarter: readIntEnv('PRIX_STARTER_MAX_LINES', 30000, 1),
    maxLinesProSoft: readIntEnv('PRIX_PRO_SOFT_MAX_LINES', 50000, 1),
    maxLinesHardCap: readIntEnv('PRIX_HARD_MAX_LINES', 60000, 1),
    maxFiles: isFreeTier ? readIntEnv('PRIX_FREE_MAX_FILES', 12, 0) : 0,
    hunkMaxChars: isFreeTier
      ? readIntEnv('PRIX_FREE_HUNK_MAX_CHARS', 7500, 500)
      : readIntEnv('PRIX_PAID_HUNK_MAX_CHARS', 24000, 500),
    maxBatchTokens: isFreeTier
      ? readIntEnv('PRIX_FREE_MAX_BATCH_TOKENS', 8000, 1000)
      : readIntEnv('PRIX_PAID_MAX_BATCH_TOKENS', 40000, 1000),
    maxBatches: isFreeTier ? readIntEnv('PRIX_FREE_MAX_BATCHES', 6, 0) : 0,
    maxBatchesPerFile: isFreeTier
      ? readIntEnv('PRIX_FREE_MAX_BATCHES_PER_FILE', 2, 0)
      : 0,
    concurrency: isFreeTier ? readIntEnv('PRIX_FREE_CONCURRENCY', 2, 1) : 0
  }
}
