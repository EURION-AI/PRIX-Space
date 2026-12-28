const info = console.log
const debug =
  process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => {}

import {minimatch} from 'minimatch'

import {TokenLimits} from './limits'

export class Options {
  debug: boolean

  disableReview: boolean

  disableReleaseNotes: boolean

  maxFiles: number

  reviewSimpleChanges: boolean

  reviewCommentLGTM: boolean

  pathFilters: PathFilter

  systemMessage: string

  lightModel: string

  heavyModel: string

  modelTemperature: number

  retries: number

  timeoutMS: number

  concurrencyLimit: number

  githubConcurrencyLimit: number

  lightTokenLimits: TokenLimits

  heavyTokenLimits: TokenLimits

  apiBaseUrl: string

  language: string

  createRemedyPR: boolean

  enableAutoPR: boolean // SECURITY: require explicit opt-in for auto PR creation

  strictMode: boolean // When true, posts style/naming issues. When false, skips them to avoid "eslint bot syndrome"

  static getEnvModel(): string {
    return (
      process.env.OPENROUTER_MODEL?.trim() || 'deepseek/deepseek-v4.1-flash-1214'
    )
  }

  static getEnvLightModel(): string {
    return (
      process.env.OPENROUTER_LIGHT_MODEL?.trim() || Options.getEnvModel()
    )
  }

  static getEnvPaidModel(): string {
    return (
      process.env.OPENROUTER_PAID_MODEL?.trim() || Options.getEnvModel()
    )
  }

  static getEnvAutofixModel(): string {
    return (
      process.env.OPENROUTER_AUTOFIX_MODEL?.trim() || Options.getEnvPaidModel()
    )
  }

  static getEnvPlanModel(): string {
    return (
      process.env.OPENROUTER_PLAN_MODEL?.trim() || Options.getEnvPaidModel()
    )
  }

  static getEnvJudgeModel(): string {
    return (
      process.env.OPENROUTER_JUDGE_MODEL?.trim() || Options.getEnvLightModel()
    )
  }

  static getMinIssueScore(): number {
    const parsed = parseFloat(process.env.PRIX_MIN_ISSUE_SCORE || '7')
    return Number.isFinite(parsed) ? Math.max(0, Math.min(10, parsed)) : 7
  }

  static getEnvFallbackModels(): string[] {
    const raw = process.env.OPENROUTER_FALLBACK_MODELS
    if (raw && raw.trim().length > 0) {
      return raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    }
    return Options.FREE_TIER_MODELS
  }

  static readonly FREE_TIER_MODELS = [
    'deepseek/deepseek-v4-flash-0731',
    'deepseek/deepseek-v4.1-flash'
  ]

  // Primary model for paid tier (env-overridable)
  static get PAID_PRIMARY_MODEL(): string {
    return Options.getEnvPaidModel()
  }
  // Paid fallback if primary fails
  static readonly PAID_FALLBACK_MODEL = 'deepseek/deepseek-v4-flash-0731'

  static get PAID_REVIEW_FALLBACKS(): string[] {
    return Options.getEnvFallbackModels()
  }

  static get PAID_AUTOFIX_FALLBACKS(): string[] {
    return Options.getEnvFallbackModels()
  }

  static get PAID_PLAN_FALLBACKS(): string[] {
    return Options.getEnvFallbackModels()
  }

  static selectReviewModel(_totalLinesChanged: number): string {
    return Options.getEnvPaidModel()
  }

  static readonly HEAVY_MODELS = [
    'deepseek/deepseek-v4.1-flash-1214',
    'deepseek/deepseek-v4-flash-0731',
    'deepseek/deepseek-v4.1-flash'
  ]

  static readonly LIGHT_MODELS = [
    'llama-3.1-8b-instant',

    'groq/compound',

    'groq/compound-mini',

    'llama-3.2-11b-vision-preview'
  ]

  static readonly SECURITY_MODELS = [
    'openai/gpt-oss-safeguard-20b',

    'meta-llama/llama-guard-4-12b',

    'meta-llama/llama-prompt-guard-2-86m',

    'meta-llama/llama-prompt-guard-2-22m'
  ]

  constructor(
    debug = true,

    disableReview = false,

    disableReleaseNotes = false,

    maxFiles = '0',

    reviewSimpleChanges = false,

    reviewCommentLGTM = false,

    pathFilters: string[] | null = null,

    systemMessage = '',

    lightModel = 'deepseek/deepseek-v4.1-flash-1214',

    heavyModel = 'deepseek/deepseek-v4.1-flash-1214',

    modelTemperature = '0.0',

    retries = '3',

    timeoutMS = '120000',

    concurrencyLimit = '6',

    githubConcurrencyLimit = '6',

    apiBaseUrl = 'https://openrouter.ai/api/v1',

    language = 'en-US',

    createRemedyPR = false,

    enableAutoPR = false,

    strictMode = false
  ) {
    this.debug = debug

    this.disableReview = disableReview

    this.disableReleaseNotes = disableReleaseNotes

    this.maxFiles = parseInt(maxFiles)

    this.reviewSimpleChanges = reviewSimpleChanges

    this.reviewCommentLGTM = reviewCommentLGTM

    this.pathFilters = new PathFilter(pathFilters)

    this.systemMessage = systemMessage

    this.lightModel = lightModel

    this.heavyModel = heavyModel

    this.modelTemperature = parseFloat(modelTemperature)

    this.retries = parseInt(retries)

    this.timeoutMS = parseInt(timeoutMS)

    this.concurrencyLimit = parseInt(concurrencyLimit)

    this.githubConcurrencyLimit = parseInt(githubConcurrencyLimit)

    this.apiBaseUrl = apiBaseUrl

    this.language = language

    this.createRemedyPR = createRemedyPR

    this.enableAutoPR = enableAutoPR

    this.strictMode = strictMode

    this.lightTokenLimits = new TokenLimits(this.lightModel)

    this.heavyTokenLimits = new TokenLimits(this.heavyModel)
  }

  // print all options using core.info

  print(): void {
    info(`debug: ${this.debug}`)

    info(`disable_review: ${this.disableReview}`)

    info(`disable_release_notes: ${this.disableReleaseNotes}`)

    info(`max_files: ${this.maxFiles}`)

    info(`review_simple_changes: ${this.reviewSimpleChanges}`)

    info(`review_comment_lgtm: ${this.reviewCommentLGTM}`)

    info(`path_filters: ${this.pathFilters}`)

    info(`system_message: ${this.systemMessage}`)

    info(`light_model: ${this.lightModel}`)

    info(`heavy_model: ${this.heavyModel}`)

    info(`model_temperature: ${this.modelTemperature}`)

    info(`retries: ${this.retries}`)

    info(`timeout_ms: ${this.timeoutMS}`)

    info(`concurrency_limit: ${this.concurrencyLimit}`)

    info(`github_concurrency_limit: ${this.githubConcurrencyLimit}`)

    info(`summary_token_limits: ${this.lightTokenLimits.string()}`)

    info(`review_token_limits: ${this.heavyTokenLimits.string()}`)

    info(`api_base_url: ${this.apiBaseUrl}`)

    info(`language: ${this.language}`)

    info(`create_remedy_pr: ${this.createRemedyPR}`)

    info(`enable_auto_pr: ${this.enableAutoPR}`)

    info(`strict_mode: ${this.strictMode}`)
  }

  checkPath(path: string): boolean {
    const ok = this.pathFilters.check(path)

    debug(`checking path: ${path} => ${ok}`)

    return ok
  }
}

export class PathFilter {
  private readonly rules: Array<[string /* rule */, boolean /* exclude */]>

  constructor(rules: string[] | null = null) {
    this.rules = []

    if (rules != null) {
      for (const rule of rules) {
        const trimmed = rule?.trim()

        if (trimmed) {
          if (trimmed.startsWith('!')) {
            this.rules.push([trimmed.substring(1).trim(), true])
          } else {
            this.rules.push([trimmed, false])
          }
        }
      }
    }
  }

  check(path: string): boolean {
    if (this.rules.length === 0) {
      return true
    }

    let included = false

    let excluded = false

    let inclusionRuleExists = false

    for (const [rule, exclude] of this.rules) {
      if (minimatch(path, rule)) {
        if (exclude) {
          excluded = true
        } else {
          included = true
        }
      }

      if (!exclude) {
        inclusionRuleExists = true
      }
    }

    return (!inclusionRuleExists || included) && !excluded
  }
}

export class AIOptions {
  model: string

  tokenLimits: TokenLimits

  constructor(
    model = 'deepseek/deepseek-v4.1-flash-1214',
    tokenLimits: TokenLimits | null = null
  ) {
    this.model = model

    if (tokenLimits != null) {
      this.tokenLimits = tokenLimits
    } else {
      this.tokenLimits = new TokenLimits(model)
    }
  }
}
