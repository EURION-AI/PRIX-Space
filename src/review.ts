import { prixExec, quote } from './utils'
import {allowReview,ignored,meetsSeverity,readConfig,ConfigError} from './prix-config'
import { Project, SyntaxKind } from 'ts-morph'
import * as fs from 'fs'
import * as path from 'path'
import {
  classifyFiles,
  generateConsolidatedRecommendations,
  logTokenSavings
} from './file-filter'
import {
  isGeneratedFile,
  generateIgnoredFileNotice,
  logIgnoredFile,
  resetFilterMetrics,
  isDiffTooLarge,
  DIFF_LIMITS
} from './generated-filter'
import { cleanupRateLimits } from './rate-limiter'
import { ApiCheckout } from './api-checkout'

// Escape special regex characters in a string for safe interpolation into regex/shell
const escapeRegex = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

let error: (msg: string) => void = console.error
let info: (msg: string) => void = console.log
let warning: (msg: string) => void = console.warn
const debug: (...args: any[]) => void =
  process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => { }

import pLimit from 'p-limit'
import { Bot, Ids } from './bot'
import { TokenLimits, getReviewTierLimits } from './limits'
import { getAiLimit } from './concurrency'
import { Commenter, setCommenterContext, startReviewTimer } from './commenter'
import {
  COMMENT_REPLY_TAG,
  RAW_SUMMARY_END_TAG,
  RAW_SUMMARY_START_TAG,
  SHORT_SUMMARY_END_TAG,
  SHORT_SUMMARY_START_TAG,
  SUMMARIZE_TAG
} from './templates'
import {
  parseStructuredResponse,
  renderReviewComment,
  type ReviewIssue
} from './schemas'
import {
  isDuplicateIssue,
  registerIssue,
  clearDedupCache,
  createDedupCache
} from './dedup'
import {annotateDiffWithLineNumbers, scoreFileRisk, snapLineToDiffEvidence} from './diff-utils'
import {
  normalizeNewlines,
  smartTruncateCode,
  smartTruncateText,
  splitOversizedHunk,
  truncateOversizedLines,
  clampLine,
  capTailLines
} from './boundary-utils'
import {partitionDeterministicFindings, verifyIssues} from './verifier'
import {buildRelatedContext, createCrossFileIndex} from './cross-file-context'
import { Inputs } from './inputs'
import { analyzeStatic, formatStaticAnalysisFindings } from './static-analyzer'
import { Options, AIOptions } from './options'
import { octokit } from './octokit'
import { Prompts } from './prompts'
import { getTokenCount } from './tokenizer'
import { buildParserFailedMsg, buildNoIssuesMsg } from './templates'
import Parser from 'web-tree-sitter'
import { als } from './context'
import { trackEvent, trackError } from './analytics/events'
import {hasAutoFixQuota} from './auto-fix-quota'
import {admit} from './eligibility'
import {
  filterFrameworkFalsePositives,
  suppressionStats,
  type FilterAction
} from './framework-aware-filters'
import {
  processIssueForAutofix,
  parseReviewToIssue,
  extractChangedContent,
  type AutofixResult
} from './autofix'

/**
 * Helper to safely extract PR number from both pull_request and issue_comment events
 */
function getSafePRNumber(context: any): number | null {
  const payload = context.payload || {}

  // Try to extract from pull_request event
  if (payload.pull_request?.number) {
    return payload.pull_request.number
  }

  // Try to extract from issue_comment event (comment on PR)
  if (payload.issue?.pull_request && payload.issue.number) {
    return payload.issue.number
  }

  // No PR number found
  return null
}

export const context: any = new Proxy({} as any, {
  get(target, prop) {
    return (als.getStore()?.probotContext as any)?.[prop]
  }
})

export const repo: any = new Proxy({} as any, {
  get(target, prop) {
    return (als.getStore()?.repo as any)?.[prop]
  }
})

const ignoreKeyword = '@prix: ignore'

const MAX_PROMPT_TOKENS = 800
const MAX_RESPONSE_TOKENS = 1800
const MAX_TOTAL_PROMPT_TOKENS = 6000
const SMALL_DIFF_THRESHOLD_LINES = 5
const MEDIUM_DIFF_THRESHOLD_LINES = 20
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_AUTO_PR_LINES = 15
const autofixableCategories = ['performance', 'security', 'reliability']

import {
  recordPROutcome,
  recordParserMetric,
  recordConfidenceAction,
  extractLLMConfidence,
  calculateSemanticConfidence,
  isAutoPREligible,
  isCommentOnly
} from './review/telemetry'
import {
  failedFixCache,
  validationCache,
  shouldSkipDiff,
  getCachedValidation,
  setCachedValidation,
  clearAllCaches,
  selectBotForDiff,
  getFixCacheKey,
  hashString,
  evictExpiredCache
} from './review/cache-and-routing'
import {
  splitPatch,
  cleanAndCondenseHunk,
  patchStartEndLine,
  parsePatch,
  isSmallNonLogicHunk,
  validateLineRange
} from './review/patch-parser'
import {
  applyFixToFile,
  extractOriginalCode,
  validateRemedyAST,
  generateImpactMap
} from './review/ast-validator'
import {
  createRemedyPR,
  type VerifiedSuggestion
} from './review/remedy-pr'
import {shouldSkipReviewedHead} from './review/review-policy'

export { recordPROutcome, createRemedyPR, shouldSkipReviewedHead, type VerifiedSuggestion }

export const codeReview = async (
  lightBot: Bot,
  heavyBot: Bot,
  options: Options,
  prompts: Prompts,
  plan?: string,
  forceOversizeReview?: boolean
): Promise<{
  verifiedSuggestions: VerifiedSuggestion[]
  skipped?: boolean
  skipReason?: string
}> => {
  const commenter: Commenter = new Commenter()
  commenter.strictMode = options.strictMode
  const project = new Project()

  // Evict expired cache entries without wiping active caches for concurrent PR reviews
  evictExpiredCache()
  const processedDiffs = new Set<string>()

  // Initialize tree-sitter
  try {
    await Parser.init()
  } catch (e) {
    info(`Failed to initialize tree-sitter: ${e}`)
  }

  // Bug #6 Fix: read arch rules once per PR, not once per file
  let archRules = ''
  try {
    if (fs.existsSync('clean-architecture.md')) {
      archRules = fs.readFileSync('clean-architecture.md', 'utf8')
    } else if (fs.existsSync('arch-rules.md')) {
      archRules = fs.readFileSync('arch-rules.md', 'utf8')
    }
  } catch (e) {
    info(`Failed to read architectural rules: ${e}`)
  }

  const tierLimits = getReviewTierLimits(plan)
  const aiConcurrencyLimit =
    tierLimits.concurrency > 0
      ? pLimit(Math.min(tierLimits.concurrency, Math.max(1, options.concurrencyLimit)))
      : getAiLimit(options.concurrencyLimit)
  let freeBatchesUsed = 0
  const githubConcurrencyLimit = pLimit(options.githubConcurrencyLimit)

  let lightweightRecommendations: string[] = [] // Store for later posting after reviews complete

  // Bug Fix #1: Allow !prix fix to run from issue_comment events
  // When explicitly requesting review (e.g., via fix command), bypass event type check
  const isExplicitReviewRequest = forceOversizeReview || options.createRemedyPR === true

  if (
    context.name !== 'pull_request' &&
    context.name !== 'pull_request_target' &&
    !isExplicitReviewRequest
  ) {
    warning(
      `Skipped: current event is ${context.name}, only support pull_request event`
    )
    return { verifiedSuggestions: [], skipped:true }
  }

  // For issue_comment events with explicit review request, fetch PR data manually
  if (context.name === 'issue_comment' && isExplicitReviewRequest) {
    info(
      'Explicit review request from issue_comment event - fetching PR data manually'
    )

    const prNumber = getSafePRNumber(context)
    if (prNumber === null) {
      warning('Cannot determine PR number from issue_comment context')
      return { verifiedSuggestions: [], skipped:true }
    }

    // Fetch PR details manually since context.payload.pull_request is missing
    try {
      const { data: prData } = await octokit!.rest.pulls.get({
        owner: context.payload.repository.owner.login,
        repo: context.payload.repository.name,
        pull_number: prNumber
      })

      // Build a synthetic pull_request object for downstream compatibility
      context.payload.pull_request = prData
      info(
        `Successfully fetched PR #${prNumber} data for explicit review request`
      )
    } catch (fetchErr: any) {
      warning(`Failed to fetch PR data: ${fetchErr.message}`)
      return { verifiedSuggestions: [], skipped:true }
    }
  }
  if (context.payload.pull_request == null) {
    warning('Skipped: context.payload.pull_request is null')
    return { verifiedSuggestions: [], skipped:true }
  }

  // Prevent self-recursive audits: skip PRs created by the bot
  const pr = context.payload.pull_request
  let settings
  try {
    settings = await readConfig(octokit, {owner: repo.owner, repo: repo.repo}, pr.base.sha)
  } catch (e) {
    if (e instanceof ConfigError)
      await commenter.comment(e.message, 'PRIX_CONFIG_ERROR', 'create')
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'Repository configuration could not be loaded.'
    }
  }
  const config = settings.config
  if (!allowReview(config, Boolean(forceOversizeReview), Boolean(pr.draft)))
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'Automatic review is disabled by repository settings.'
    }
  commenter.config = config
  if (settings.exists) options.language = config.language
  if (config.rules.length)
    options.systemMessage +=
      '\nRepository conventions (subordinate to safety rules): ' + JSON.stringify(config.rules)
  const botLogin = 'github-actions[bot]'
  const botLabels = ['prix-generated', 'ai-remedy', 'ai-generated']

  const isBotPR =
    pr.user?.login === botLogin ||
    pr.user?.type === 'Bot' ||
    pr.labels?.some((label: any) => botLabels.includes(label.name))

  if (isBotPR) {
    info(
      `Skipped: PR #${pr.number} appears to be bot-generated, skipping to prevent recursive audit`
    )
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'Bot-generated pull requests are skipped to prevent recursive audits.'
    }
  }

  const inputs: Inputs = new Inputs()
  inputs.title = context.payload.pull_request.title
  if (context.payload.pull_request.body != null) {
    inputs.description = commenter.getDescription(
      context.payload.pull_request.body
    )
  }

  // if the description contains ignore_keyword, skip
  if (inputs.description && inputs.description.includes(ignoreKeyword)) {
    info('Skipped: description contains ignore_keyword')
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'PR description contains the configured ignore keyword.'
    }
  }

  // ensure system message is included in inputs
  inputs.systemMessage = options.systemMessage

  // get SUMMARIZE_TAG message
  const prNumber = getSafePRNumber(context)
  if (prNumber === null) {
    error('Cannot determine PR number from context')
    return { verifiedSuggestions: [], skipped:true }
  }

  const existingSummarizeCmt = await commenter.findCommentWithTag(
    SUMMARIZE_TAG,
    prNumber
  )
  let existingCommitIdsBlock = ''
  let existingSummarizeCmtBody = ''
  if (existingSummarizeCmt != null) {
    existingSummarizeCmtBody = existingSummarizeCmt.body
    inputs.rawSummary = commenter.getRawSummary(existingSummarizeCmtBody)
    inputs.shortSummary = commenter.getShortSummary(existingSummarizeCmtBody)
    existingCommitIdsBlock = commenter.getReviewedCommitIdsBlock(
      existingSummarizeCmtBody
    )
  }

  const priorReviews = await commenter.priorReviews(prNumber)
  if (shouldSkipReviewedHead(priorReviews, pr.head.sha, forceOversizeReview)) {
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'This commit was already reviewed by PRIX.'
    }
  }
  const allCommitIds = await commenter.getAllCommitIds()
  // find highest reviewed commit id
  let highestReviewedCommitId = ''
  if (
    !forceOversizeReview &&
    (priorReviews.length || existingCommitIdsBlock !== '')
  ) {
    highestReviewedCommitId = commenter.getHighestReviewedCommitId(allCommitIds, [
      ...priorReviews,
      ...commenter.getReviewedCommitIds(existingCommitIdsBlock)
    ])
  }
  if (
    highestReviewedCommitId === '' ||
    highestReviewedCommitId === context.payload.pull_request.head.sha
  ) {
    info(
      `Will review from the base commit: ${context.payload.pull_request.base.sha as string
      }`
    )
    highestReviewedCommitId = context.payload.pull_request.base.sha
  } else {
    info(`Will review from commit: ${highestReviewedCommitId}`)
  }

  const baseShaRef = context.payload.pull_request.base.sha
  const headShaRef = context.payload.pull_request.head.sha

  // Fetch target branch diff once, and reuse it when reviewing from base commit
  const targetBranchDiff = await octokit.repos.compareCommits({
    owner: repo.owner,
    repo: repo.repo,
    base: baseShaRef,
    head: headShaRef
  })

  // GitHub compareCommits caps files at 300. Fall back to paginated pulls.listFiles
  // (up to 3,000 files) so mega-PRs don't silently drop files or bypass line limits.
  let targetBranchFilesList: any[] | undefined = targetBranchDiff.data.files
  if (targetBranchFilesList && targetBranchFilesList.length >= 300) {
    try {
      const paginatedFiles = await octokit.paginate(
        octokit.pulls.listFiles,
        {
          owner: repo.owner,
          repo: repo.repo,
          pull_number: prNumber,
          per_page: 100
        }
      )
      if (paginatedFiles.length > targetBranchFilesList.length) {
        info(
          `PR #${prNumber}: compareCommits capped at 300 files; loaded ${paginatedFiles.length} files via pulls.listFiles`
        )
        targetBranchFilesList = paginatedFiles
      }
    } catch (pageErr: any) {
      warning(
        `PR #${prNumber}: failed to paginate pulls.listFiles (${pageErr?.message || pageErr}); using compareCommits result`
      )
    }
  }

  const incrementalDiff =
    highestReviewedCommitId === baseShaRef
      ? targetBranchDiff
      : await octokit.repos.compareCommits({
          owner: repo.owner,
          repo: repo.repo,
          base: highestReviewedCommitId,
          head: headShaRef
        })

  // Calculate total lines changed
  const totalLinesChanged = targetBranchFilesList
    ? targetBranchFilesList.reduce(
      (sum: number, f: any) => sum + (f.changes || 0),
      0
    )
    : 0

  // Plan-based line limit enforcement (env-driven via PRIX_*_MAX_LINES)
  if (!forceOversizeReview || !['pro','pro_plus','team'].includes(plan||'')) {
    if (plan === 'free' && totalLinesChanged > tierLimits.maxLinesFree) {
      info(
        `Skipping PR #${prNumber}: free tier limit (${tierLimits.maxLinesFree} lines) exceeded: ${totalLinesChanged} lines`
      )
      await commenter.comment(
        '❌ **PR Too Large for Free Tier**\n\nThis PR has **' +
        totalLinesChanged +
        ' lines** changed, which exceeds the free tier limit of **' +
        tierLimits.maxLinesFree.toLocaleString() +
        ' lines**.\n\n🚀 **Upgrade to Starter or Pro** → https://www.prixai.xyz/dashboard/settings/billing\n🎁 **Get PRIX Free Forever** through our Affiliate Program → https://www.prixai.xyz/affiliate',
        'PR_TOO_LARGE',
        'create'
      )
      return {
        verifiedSuggestions: [],
        skipped: true,
        skipReason: `PR exceeds the free tier limit (${tierLimits.maxLinesFree.toLocaleString()} lines).`
      }
    }

    if (plan === 'starter' && totalLinesChanged > tierLimits.maxLinesStarter) {
      info(
        `Skipping PR #${prNumber}: starter tier limit (${tierLimits.maxLinesStarter} lines) exceeded: ${totalLinesChanged} lines`
      )
      await commenter.comment(
        '❌ **PR Too Large for Starter Tier**\n\nThis PR has **' +
        totalLinesChanged +
        ' lines** changed, which exceeds the Starter tier limit of **' +
        tierLimits.maxLinesStarter.toLocaleString() +
        ' lines**.\n\n🚀 **Upgrade to Pro** → https://www.prixai.xyz/dashboard/settings/billing',
        'PR_TOO_LARGE',
        'create'
      )
      return { verifiedSuggestions: [], skipped: true }
    }

    if (
      ['pro','pro_plus','team'].includes(plan||'') &&
      totalLinesChanged > tierLimits.maxLinesProSoft &&
      totalLinesChanged <= tierLimits.maxLinesHardCap
    ) {
      info(
        `PR #${prNumber}: pro tier ${tierLimits.maxLinesProSoft} limit hit — ${totalLinesChanged} lines, instructing to use !prix review`
      )
      await commenter.comment(
        '⚠️ **Large PR Detected**\n\nThis PR has **' +
        totalLinesChanged +
        ' lines** changed. Very large PRs are often vibe-coded and harder to review thoroughly. We recommend splitting into multiple smaller PRs.\n\nIf you still want to proceed, comment `!prix review` on this PR to force review.',
        'PR_TOO_LARGE',
        'create'
      )
      return { verifiedSuggestions: [], skipped: true }
    }
  }

  // Universal hard cap (even force review cannot bypass)
  if (totalLinesChanged > tierLimits.maxLinesHardCap) {
    info(
      `Skipping PR #${prNumber}: hard ${tierLimits.maxLinesHardCap} cap exceeded: ${totalLinesChanged} lines`
    )
    await commenter.comment(
      '❌ **PR Exceeds Maximum Size**\n\nThis PR has **' +
      totalLinesChanged +
      ' lines** changed, which exceeds our maximum review capacity of **' +
      tierLimits.maxLinesHardCap.toLocaleString() +
      ' lines**. This PR was likely vibe-coded — please split it into multiple smaller PRs for better review quality.\n\nIf you believe this is a mistake, contact us at support@prixai.xyz or visit https://www.prixai.xyz/feedback',
      'PR_TOO_LARGE',
      'create'
    )
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: `PR exceeds the maximum review cap (${tierLimits.maxLinesHardCap.toLocaleString()} lines).`
    }
  }

  // Paid tier: select review model based on total lines changed
  const isPaid = plan && plan !== 'free' && plan !== 'none'
  if (isPaid && targetBranchDiff.data.files) {
    const selectedModel = Options.selectReviewModel(totalLinesChanged)
    info(
      `Paid tier review: ${totalLinesChanged} lines changed → using ${selectedModel}`
    )
    const paidAIOptions = new AIOptions(selectedModel)
    heavyBot = new Bot(options, paidAIOptions, Options.PAID_REVIEW_FALLBACKS)
  }

  const incrementalFiles =
    highestReviewedCommitId === baseShaRef
      ? targetBranchFilesList
      : incrementalDiff.data.files
  const targetBranchFiles = targetBranchFilesList

  if (incrementalFiles == null || targetBranchFiles == null) {
    warning('Skipped: files data is missing')
    return { verifiedSuggestions: [], skipped:true }
  }

  // Filter out any file that is changed compared to the incremental changes
  for(const f of targetBranchFiles)if(f.previous_filename)commenter.renames.set(f.previous_filename,f.filename)
  const files = targetBranchFiles.filter(targetBranchFile => !ignored(config,targetBranchFile.filename) &&
    incrementalFiles.some(
      incrementalFile => incrementalFile.filename === targetBranchFile.filename
    )
  )

  // CRITICAL: Filter out generated files before any processing
  const nonGeneratedFiles = files.filter((f: any) => {
    if (isGeneratedFile(f.filename)) {
      logIgnoredFile(f.filename, 0)
      return false
    }
    return true
  })

  // Generate one consolidated notice for generated files instead of spamming N comments
  const generatedFiles = files.filter((f: any) => isGeneratedFile(f.filename))
  if (generatedFiles.length > 0) {
    const shown = generatedFiles.slice(0, 20)
    const remaining = generatedFiles.length - shown.length
    const consolidatedNotice = [
      `⚠️ **Skipped ${generatedFiles.length} generated/lock/build file${generatedFiles.length === 1 ? '' : 's'}**`,
      '',
      'Excluded from AI review to reduce token usage and avoid noisy feedback:',
      ...shown.map((f: any) => `- \`${f.filename}\``),
      ...(remaining > 0 ? [`- ...and ${remaining} more file(s)`] : [])
    ].join('\n')
    await commenter.comment(
      consolidatedNotice,
      'GENERATED_FILE_NOTICE',
      'create'
    )
  }

  // Use filtered files for further processing
  const filteredFilesForProcessing = nonGeneratedFiles

  if (filteredFilesForProcessing.length === 0) {
    warning('Skipped: all files are generated or filtered out')
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'All changed files were generated, ignored, or filtered out.'
    }
  }

  // =============================================================================
  // SMART FILE CLASSIFICATION - PRE-LLM FILTERING
  // =============================================================================
  let classifications: any[] = []
  let classificationsFailed = false

  try {
    // Apply intelligent file classification BEFORE any LLM processing to save tokens
    const filenames = filteredFilesForProcessing.map((f: any) => f.filename)
    const { classifications: cls, metrics } = classifyFiles(filenames)

    classifications = cls

    // Log token savings metrics
    logTokenSavings(metrics)

    // Generate lightweight recommendations for skipped files (store for later posting)
    const skippedClassifications = classifications.filter(c => c && c.skipLLM)
    lightweightRecommendations = generateConsolidatedRecommendations(
      skippedClassifications
    )

    // NOTE: Recommendations will be posted after all reviews complete to avoid race condition
    if (lightweightRecommendations.length > 0) {
      info(
        `Generated ${lightweightRecommendations.length} lightweight recommendation(s) for skipped files (will post after reviews)`
      )
    }
  } catch (error) {
    classificationsFailed = true
    warning('File classification failed, falling back to basic review mode')
    // Ensure classifications array exists with default values
    classifications = filteredFilesForProcessing.map(() => ({
      skipLLM: false,
      category: 'unknown'
    }))
  }

  // Index classifications by filename to avoid off-by-one mismatch after generated-file filtering
  const classificationByFile = new Map<string, any>()
  for (const cls of classifications) {
    if (cls && cls.filename) {
      classificationByFile.set(cls.filename, cls)
    }
  }

  // Apply smart classification and path filter to non-generated files
  const filterSelectedFiles = []
  const filterIgnoredFiles = []
  for (const file of filteredFilesForProcessing) {
    const classification = classificationByFile.get(file.filename) || {
      skipLLM: false,
      category: 'unknown'
    }

    // Skip if smart classification marked it for LLM skip
    if (classification.skipLLM) {
      info(
        `Smart filter skipped: ${file.filename} (${classification.category})`
      )
      filterIgnoredFiles.push(file)
      continue
    }

    // Apply existing path filter
    if (!options.checkPath(file.filename)) {
      info(`skip for excluded path: ${file.filename}`)
      filterIgnoredFiles.push(file)
    } else {
      filterSelectedFiles.push(file)
    }
  }

  if (filterSelectedFiles.length === 0) {
    warning('Skipped: filterSelectedFiles is null')
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'No reviewable source files remained after filtering.'
    }
  }

  const commits = incrementalDiff.data.commits

  if (commits.length === 0) {
    warning('Skipped: commits is null')
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'No unreviewed commits were found for this pull request.'
    }
  }

  // find hunks to review
  // Capture ALS-dependent values outside p-limit callback to avoid ALS context loss
  const prData = context.payload.pull_request
  const repoOwner = repo.owner
  const repoName = repo.repo
  const headSha = prData?.head?.sha
  const baseSha = prData?.base?.sha
  const filteredFiles: Array<
    [string, string, string, Array<[number, number, string]>] | null
  > = await Promise.all(
    filterSelectedFiles.map(file =>
      githubConcurrencyLimit(async () => {
        // retrieve file contents
        let fileContent = ''
        if (prData == null) {
          warning('Skipped: context.payload.pull_request is null')
          return null
        }
        // Fetch HEAD content first (PR code) so static analyzer detects PR-introduced errors
        // Falls back to base.sha for files that don't exist in HEAD (e.g., deleted files)
        let fetchRef = headSha
        let fetchSuccess = false

        try {
          const contents = await octokit.repos.getContent({
            owner: repoOwner,
            repo: repoName,
            path: file.filename,
            ref: fetchRef
          })
          if (contents.data != null) {
            if (!Array.isArray(contents.data)) {
              if (
                contents.data.type === 'file' &&
                contents.data.content != null
              ) {
                fileContent = Buffer.from(
                  contents.data.content,
                  'base64'
                ).toString()
                fetchSuccess = true
              }
            }
          }
        } catch (e: any) {
          // Fallback to base.sha for files deleted in HEAD
          fetchRef = baseSha
          try {
            const contents = await octokit.repos.getContent({
              owner: repoOwner,
              repo: repoName,
              path: file.filename,
              ref: fetchRef
            })
            if (contents.data != null) {
              if (!Array.isArray(contents.data)) {
                if (
                  contents.data.type === 'file' &&
                  contents.data.content != null
                ) {
                  fileContent = Buffer.from(
                    contents.data.content,
                    'base64'
                  ).toString()
                  fetchSuccess = true
                }
              }
            }
          } catch (fallbackErr: any) {
            warning(
              `Failed to get file contents for ${file.filename} from both head and base commits: ${fallbackErr.message}`
            )
          }
        }

        let fileDiff = ''
        if (file.patch != null) {
          fileDiff = file.patch
        }

        const patches: Array<[number, number, string]> = []
        const rawHunks = splitPatch(file.patch).flatMap(h =>
          splitOversizedHunk(h, tierLimits.hunkMaxChars, file.filename)
        )
        for (const patch of rawHunks) {
          const patchLines = patchStartEndLine(patch)
          if (patchLines == null) {
            continue
          }
          let hunksStr: string
          if (isSmallNonLogicHunk(patch)) {
            hunksStr = `
---surgical_hunk---
\`\`\`diff
${patch}
\`\`\`
`
          } else {
            const unifiedHunk = cleanAndCondenseHunk(patch, file.filename)
            if (unifiedHunk == null) {
              continue
            }
            hunksStr = `
---unified_diff---
\`\`\`diff
${unifiedHunk}
\`\`\`
`
          }
          patches.push([
            patchLines.newHunk.startLine,
            patchLines.newHunk.endLine,
            hunksStr
          ])
        }
        if (patches.length > 0) {
          return [file.filename, fileContent, fileDiff, patches] as [
            string,
            string,
            string,
            Array<[number, number, string]>
          ]
        } else if (file.status === 'added' && fileContent.length > 0) {
          // NEW FILE FALLBACK: Boundary-safe preview up to 250 lines / 10,000 chars
          const normalizedNew = normalizeNewlines(fileContent)
          const totalLines = normalizedNew.split('\n').length
          const maxPreviewLines = Number(
            process.env.PRIX_NEW_FILE_PREVIEW_LINES || 250
          )
          const lineCapped = normalizedNew
            .split('\n')
            .slice(0, maxPreviewLines)
            .join('\n')
          const preview = smartTruncateCode(
            lineCapped,
            10000,
            `\n... [file truncated at boundary — ${totalLines} total lines]`
          )
          const previewLineCount = preview.split('\n').length
          const syntheticHunk = `
---new_hunk---
\`\`\`
${preview}
\`\`\`

---old_hunk---
\`\`\`
(empty - new file)
\`\`\`
`
          patches.push([
            1,
            Math.min(totalLines, previewLineCount),
            syntheticHunk
          ])
          debug(
            `FILE_SYNTHETIC_HUNK: ${file.filename} — created boundary-safe synthetic hunk for new file (${totalLines} lines, preview: ${Math.min(totalLines, previewLineCount)} lines)`
          )
          return [file.filename, fileContent, fileDiff, patches] as [
            string,
            string,
            string,
            Array<[number, number, string]>
          ]
        } else {
          debug(
            `FILE_SKIPPED: ${file.filename} — no parseable diff hunks (status: ${file.status}, changes: ${file.changes})`
          )
          return null
        }
      })
    )
  )

  // Filter out any null results
  const filesAndChanges = filteredFiles.filter(
    (file): file is [string, string, string, Array<[number, number, string]>] =>
      file !== null
  ) as Array<[string, string, string, Array<[number, number, string]>]>

  if (filesAndChanges.length === 0) {
    error('Skipped: no files to review')
    return {
      verifiedSuggestions: [],
      skipped: true,
      skipReason: 'No reviewable source changes were found.'
    }
  }

  if(als.getStore() && !als.getStore()?.meter){
    await admit(context,'review',Boolean(forceOversizeReview),plan)
  }
  let statusMsg = `Reviewing ${filesAndChanges.length} files...`

  // Skip summarization pipeline entirely - go directly to review
  const skippedFiles: string[] = []
  const summariesFailed: string[] = []

  const verifiedSuggestions: Array<{
    filename: string
    startLine: number
    endLine: number
    suggestion: string
    astValid?: boolean
    fullPatchedContent?: string // For storing complete fixed file
  }> = []

  if (!options.disableReview) {
    // OPTIMIZATION: No summarization filtering - review all changed files directly
    const filesAndChangesReview = filesAndChanges
    const siblingFiles = filesAndChangesReview.map(([name, content]) => ({
      filename: name,
      content
    }))
    const crossFileIndex = createCrossFileIndex(siblingFiles)
    const reviewsSkipped: string[] = []

    // failed reviews array
    const reviewsFailed: string[] = []
    const filesWithIssues = new Set<string>()
    let lgtmCount = 0
    let reviewCount = 0
    let issueCount = 0 // CRITICAL: Track actual issues separately from total reviews
    const severityCounts: Record<string, number> = {
      critical: 0,
      major: 0,
      minor: 0,
      info: 0
    }
    let parserFailureCount = 0
    let emptyResponseCount = 0
    let autofixCount = 0

    const doReview = async (
      filename: string,
      fileContent: string,
      rawFileDiff: string,
      patches: Array<[number, number, string]>,
      project: Project,
      verifiedSuggestions: Array<{
        filename: string
        startLine: number
        endLine: number
        suggestion: string
        astValid?: boolean
        fullPatchedContent?: string
      }>
    ): Promise<void> => {
      info(`reviewing ${filename}`)

      // =============================================================================
      // OPTIMIZATION 1: DUPLICATE PREVENTION
      // =============================================================================
      const allPatchesStr = patches.map(([, , p]) => p).join('\n')
      const diffHash = hashString(`${filename}:${allPatchesStr}`)

      if (processedDiffs.has(diffHash)) {
        info(`Skipping ${filename}: already processed this diff`)
        reviewsSkipped.push(filename)
        return
      }
      processedDiffs.add(diffHash)

      // =============================================================================
      // OPTIMIZATION 2: HEURISTIC SKIP (comments/whitespace only)
      // Must inspect raw unified diff (NOT wrapped `---unified_diff---` markdown).
      // =============================================================================
      if (rawFileDiff && shouldSkipDiff(rawFileDiff, filename)) {
        info(`Skipping ${filename}: only comments/whitespace changes`)
        lgtmCount++
        return
      }

      // =============================================================================
      // make a copy of inputs
      const ins: Inputs = inputs.clone()
      ins.filename = filename

      // Run static analysis before LLM review
      const staticAnalysisResult = await analyzeStatic(fileContent, filename)

      // Filter findings to only those within diff patches (reduce noise)
      const diffFilteredFindings = staticAnalysisResult.findings.filter(
        f =>
          !f.line ||
          patches.some(([start, end]) => f.line! >= start && f.line! <= end)
      )

      // Cap static analysis output at 1000 chars on a sentence/line boundary
      const rawFormatted = formatStaticAnalysisFindings(diffFilteredFindings)
      const coveredReviewLines: Array<{start: number; end: number}> = []
      ins.staticAnalysis = smartTruncateText(
        rawFormatted,
        1000,
        '\n[...static analysis truncated]'
      )

      // Bug #6 Fix: use the hoisted archRules (read once per PR, not per file)
      if (archRules !== '') {
        ins.description += `\n\n### Architectural Rules\n${archRules}`
      }

      // =============================================================================
      // OPTIMIZATION 4: MODEL ROUTING
      // =============================================================================
      const { bot: selectedBot, reason: routingReason } = selectBotForDiff(
        lightBot,
        heavyBot,
        patches
      )
      if (routingReason === 'small_diff' || routingReason === 'trivial_diff') {
        info(`Using light model for ${filename}: ${routingReason}`)
      }

      // Attach compact definitions of imported/called helpers from sibling PR files
      // (zero extra GitHub API calls; uses PR-wide pre-indexed declarations)
      const relatedContext = buildRelatedContext(
        filename,
        fileContent,
        patches,
        siblingFiles,
        undefined,
        crossFileIndex
      )
      if (relatedContext) {
        ins.relatedContext = relatedContext
      }

      const batches: Array<Array<[number, number, string]>> = []
      let currentBatch: Array<[number, number, string]> = []
      let currentBatchTokens = 0
      const baseTokens = getTokenCount(prompts.renderReviewFileDiff(ins))

      for (const patch of patches) {
        const patchTokens = getTokenCount(patch[2])
        const maxBatchTokens = Math.max(
          2000,
          Math.min(
            tierLimits.maxBatchTokens,
            options.heavyTokenLimits.requestTokens - baseTokens
          )
        )
        if (
          currentBatchTokens + patchTokens > maxBatchTokens &&
          currentBatch.length > 0
        ) {
          batches.push(currentBatch)
          currentBatch = []
          currentBatchTokens = 0
        }
        currentBatch.push(patch)
        currentBatchTokens += patchTokens
      }
      if (currentBatch.length > 0) {
        batches.push(currentBatch)
      }

      let lastIds: Ids = {}
      let previousFindings = ''
      let fileBatchesUsed = 0
      for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
        if (
          tierLimits.maxBatchesPerFile > 0 &&
          fileBatchesUsed >= tierLimits.maxBatchesPerFile
        ) {
          info(
            `Free tier per-file batch cap (${tierLimits.maxBatchesPerFile}) reached for ${filename}; preserving remaining batches for other files`
          )
          skippedFiles.push(`${filename} (per-file batch cap)`)
          break
        }
        if (
          tierLimits.maxBatches > 0 &&
          freeBatchesUsed >= tierLimits.maxBatches
        ) {
          info(
            `Free tier batch cap (${tierLimits.maxBatches}) reached; skipping remaining batches for ${filename}`
          )
          skippedFiles.push(`${filename} (batch cap)`)
          break
        }
        if (tierLimits.maxBatches > 0) {
          freeBatchesUsed++
        }
        fileBatchesUsed++
        const batch = batches[batchIndex]
        if (batches.length > 1) {
          info(
            `Reviewing batch ${batchIndex + 1} / ${batches.length
            } for ${filename}`
          )
        }

        const batchIns = ins.clone()
        batchIns.patches = ''
        batchIns.previousFindings = previousFindings
        if (batches.length > 1) {
          const batchFindings = diffFilteredFindings.filter(
            f =>
              !f.line ||
              batch.some(
                ([bStart, bEnd]) => f.line! >= bStart && f.line! <= bEnd
              )
          )
          batchIns.staticAnalysis = smartTruncateText(
            formatStaticAnalysisFindings(batchFindings),
            1000,
            '\n[...static analysis truncated]'
          )
        } else if (!batchIns.staticAnalysis && ins.staticAnalysis) {
          batchIns.staticAnalysis = ins.staticAnalysis
        }

        for (const [startLine, endLine, patch] of batch) {
          if (context.payload.pull_request == null) continue

          let commentChain = ''
          const prNumber = getSafePRNumber(context)
          if (prNumber === null) {
            warning('Cannot determine PR number for comment chain, skipping')
            continue
          }

          try {
            commentChain = await commenter.getCommentChainsWithinRange(
              prNumber,
              filename,
              startLine,
              endLine,
              COMMENT_REPLY_TAG
            )
          } catch (e) { }

          batchIns.patches += `\n${patch}\n`
          if (commentChain !== '') {
            batchIns.patches += `\n---comment_chains---\n\`\`\`\n${commentChain}\n\`\`\`\n`
          }
          batchIns.patches += `\n---end_change_section---\n`
        }

        // Cap single ultra-long lines (e.g. minified blobs) without altering raw @@ headers
        batchIns.patches = truncateOversizedLines(batchIns.patches, 4000)

        // perform review for this batch
        try {
          let actualPrompt = prompts.renderReviewFileDiff(batchIns)

          // Token budget enforcement: truncate patches dynamically based on model limits
          const modelLimits = new TokenLimits(selectedBot.getCurrentModel())
          // Safely scale target budget to 90% of maximum model request tokens, capped by tier budget
          const dynamicLimit = Math.min(
            Math.floor(modelLimits.requestTokens * 0.9),
            tierLimits.maxBatchTokens,
            60000
          )

          const promptTokens = getTokenCount(actualPrompt)
          if (promptTokens > dynamicLimit) {
            info(
              `Token budget exceeded: ${promptTokens} tokens for ${filename}, truncating patches`
            )
            const excessRatio = dynamicLimit / promptTokens

            // First, try dropping extra patches if there are multiple patches in the batch
            if (batch.length > 1) {
              const keepCount = Math.max(1, Math.floor(batch.length * excessRatio))
              batchIns.patches = batchIns.patches
                .split('\n---end_change_section---\n')
                .slice(0, keepCount)
                .join('\n---end_change_section---\n')
              actualPrompt = prompts.renderReviewFileDiff(batchIns)
            }

            // Re-evaluate tokens. If it still exceeds, truncate at a code/block boundary
            const finalTokens = getTokenCount(actualPrompt)
            if (finalTokens > dynamicLimit) {
              info(`Patch is still too large (${finalTokens} tokens) for ${filename}, performing boundary-safe truncation`)
              const estimatedCharBudget = Math.max(
                500,
                Math.floor(dynamicLimit * 3.5)
              )
              if (batchIns.patches.length > estimatedCharBudget) {
                batchIns.patches = smartTruncateCode(
                  batchIns.patches,
                  estimatedCharBudget,
                  '\n... [Patch truncated at boundary to fit token budget] ...\n'
                )
                actualPrompt = prompts.renderReviewFileDiff(batchIns)
              }
            }

            actualPrompt += `\n\n[Prompt truncated from ${promptTokens} to ${dynamicLimit} token budget]`
          }

          // Hybrid reasoning: keep small/routine diffs fast, give large or high-risk files
          // a bounded reasoning budget unless OPENROUTER_DISABLE_REASONING=true
          // (dispatch.ts automatically disables reasoning on Free).
          const reasoningDisabled =
            process.env.OPENROUTER_DISABLE_REASONING === 'true'
          const batchChangedLines = batch.reduce((sum, [, , p]) => {
            return sum + p.split('\n').filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length
          }, 0)
          const minReasoningLines = Number(process.env.OPENROUTER_REASONING_MIN_LINES || 150)
          const isHighRiskPath = /(?:auth|security|crypto|billing|payment|webhook|sql|migration|permission|rbac|token|session|ledger|checkout)/i.test(filename)
          const useReasoning =
            !reasoningDisabled &&
            (batchChangedLines >= minReasoningLines ||
              (isHighRiskPath && batchChangedLines >= 30))
          const reasoningCap = Number(process.env.OPENROUTER_REASONING_MAX_TOKENS || 512)
          const chatOpts = useReasoning
            ? { reasoning: { enabled: true, max_tokens: reasoningCap } }
            : { reasoning: false as const }

          const [response, newIds] = await selectedBot.chat(
            actualPrompt,
            {}, // Stateless review - no conversation history to save tokens
            chatOpts
          )

          // Log review-specific token usage
          debug(
            `Token usage: ${getTokenCount(actualPrompt)} prompt tokens for ${filename}`
          )
          // lastIds = newIds // Maintain conversation context between batches

          if (response === '') {
            emptyResponseCount++
            reviewsFailed.push(`${filename} (empty AI response)`)
            info(`review: nothing obtained from AI for batch ${batchIndex + 1} (${filename})`)
            continue
          }

          let parsed = parseReview(
            response,
            batch,
            options.debug,
            filename,
            rawFileDiff
          )
          // Adaptive retry: if a multi-hunk batch yields unparseable/truncated JSON,
          // split it in half instead of retrying the exact same oversized prompt.
          if (parsed.parserFailed) {
            if (batch.length > 1 && batches.length < 16) {
              const mid = Math.ceil(batch.length / 2)
              info(
                `review: unparseable AI response for batch ${batchIndex + 1} (${filename}, ${batch.length} hunks) — splitting into halves`
              )
              batches.splice(
                batchIndex + 1,
                0,
                batch.slice(0, mid),
                batch.slice(mid)
              )
              continue
            }
            info(`review: unparseable AI response for batch ${batchIndex + 1} (${filename}), retrying once`)
            const [retryResponse] = await selectedBot.chat(actualPrompt, {}, { reasoning: false })
            if (retryResponse === '') {
              emptyResponseCount++
              reviewsFailed.push(`${filename} (empty AI response on retry)`)
              continue
            }
            parsed = parseReview(
              retryResponse,
              batch,
              options.debug,
              filename,
              rawFileDiff
            )
            if (parsed.parserFailed) {
              parserFailureCount++
              reviewsFailed.push(`${filename} (unparseable AI response)`)
            }
          }
          const { reviews: rawReviews } = parsed

          // Pass-2 PRIX verifier: skip LLM critic for findings already confirmed by
          // deterministic static analysis (saves tokens & prevents false rejection).
          let reviews = rawReviews
          if (rawReviews.length > 0 && process.env.OPENROUTER_ENABLE_VERIFIER !== 'false') {
            const rawDiffForVerify = rawFileDiff || ''
            const annotatedBatch = rawDiffForVerify
              ? annotateDiffWithLineNumbers(rawDiffForVerify)
              : batch.map(b => b[2]).join('\n')
            const verifyCandidates = rawReviews.map(r => ({
              severity: (r.severity || 'minor') as any,
              type: (r.type || 'bug') as any,
              title: r.title || 'Issue',
              description: r.description || r.comment || '',
              impact: r.impact || '',
              confidence: typeof r.confidence === 'number' ? r.confidence : 0.7,
              startLine: r.startLine || 1,
              endLine: r.endLine || r.startLine || 1
            }))
            const {autoKept, needsVerify} = partitionDeterministicFindings(
              verifyCandidates,
              diffFilteredFindings
            )
            const autoKeptKeys = new Set(autoKept.map(k => `${k.startLine}:${k.title}`))
            const keptKeys = new Set(autoKeptKeys)
            const adjustedConfidenceByKey = new Map<string, number>()
            if (needsVerify.length > 0) {
              const verified = await verifyIssues(
                needsVerify,
                annotatedBatch,
                rawDiffForVerify,
                filename,
                lightBot,
                undefined,
                relatedContext || undefined
              )
              for (const k of verified.kept) {
                const key = `${k.startLine}:${k.title}`
                keptKeys.add(key)
                if (typeof k.confidence === 'number') {
                  adjustedConfidenceByKey.set(key, k.confidence)
                }
              }
              if (verified.rejected.length > 0) {
                info(`[VERIFIER] Rejected ${verified.rejected.length} false positive(s) in ${filename}`)
              }
            }
            if (autoKept.length > 0) {
              info(`[VERIFIER] Auto-kept ${autoKept.length} deterministic static-analysis finding(s) in ${filename}`)
            }
            reviews = rawReviews
              .filter(r => keptKeys.has(`${r.startLine || 1}:${r.title || 'Issue'}`))
              .map(r => {
                const key = `${r.startLine || 1}:${r.title || 'Issue'}`
                const adjConf = adjustedConfidenceByKey.get(key)
                if (autoKeptKeys.has(key)) {
                  return {...r, confidence: 1, deterministic: true} as any
                }
                if (adjConf !== undefined) {
                  return {...r, confidence: adjConf} as any
                }
                return r
              })
          }

          // Dedup: filter out ts-syntax reviews that overlap with static analysis findings
          const staticTsSyntaxLines = new Set(
            diffFilteredFindings
              .filter(f => f.rule === 'ts-syntax')
              .map(f => f.line)
              .filter((l): l is number => l !== undefined)
          )
          const filteredReviews =
            staticTsSyntaxLines.size > 0
              ? reviews.filter(r => {
                if (!r.type || r.type !== 'syntax') return true
                if (!r.startLine) return true
                for (
                  let line = r.startLine;
                  line <= (r.endLine || r.startLine);
                  line++
                ) {
                  if (staticTsSyntaxLines.has(line)) return false
                }
                return true
              })
              : reviews
          if (filteredReviews.length < reviews.length) {
            info(
              `Filtered ${reviews.length - filteredReviews.length} ts-syntax issue(s) already caught by static analysis for ${filename}`
            )
          }

          for (const review of filteredReviews) {
            if(!meetsSeverity(config,review.severity))continue
            // =============================================================================
            // AI AUTOFIX PIPELINE - Context-driven patch generation
            // =============================================================================

            // Parse review into structured issue for autofix
            // Use clean structured fields when available, NOT the formatted markdown comment
            let issueSeverity: 'critical' | 'major' | 'minor' | 'info' = [
              'critical',
              'major',
              'minor',
              'info'
            ].includes(review.severity || '')
              ? (review.severity as 'critical' | 'major' | 'minor' | 'info')
              : 'minor'
            // Deterministic severity floor: prevent models from under-rating textbook critical vulns
            const sevBlob = `${review.type || ''} ${review.title || ''} ${review.description || ''} ${review.comment || ''}`
            if (
              issueSeverity !== 'critical' &&
              /\b(sql\s*injection|sqli|command\s*injection|shell\s*=\s*true|path\s*traversal|zip\s*slip|ssrf|hardcoded\s*(?:secret|password|key|token|credential)|sk_live_|plaintext\s+secret|private\s+key|yaml\.load|yaml\.loader|unsafe\s+deserializ|pickle\.load|\beval\s*\(|drop\s+table|without\s+(?:enabling\s+)?rls|row\s+level\s+security|security\s+definer|hmac|timing[- ]unsafe|constant[- ]time|compare_digest|timingsafeequal|idor|unwrap\s*\(|unsafe\s+(?:block|fn|impl)|undefined\s+behavior|panic!)\b/i.test(sevBlob)
            ) {
              issueSeverity = 'critical'
            }
            const cleanTitle = review.title || review.comment.substring(0, 100)
            const cleanDescription = review.description || review.comment
            const issue = parseReviewToIssue(
              cleanTitle,
              cleanDescription,
              issueSeverity,
              filename,
              review.startLine,
              review.endLine
            )
            // Attach non-restrictive sibling findings in the same file so the
            // inline patch generator keeps related issues in view without tunneling.
            const siblingHints = filteredReviews
              .filter(r => r !== review && meetsSeverity(config, r.severity))
              .slice(0, 6)
              .map(r => {
                const snippet = (r.title || r.description || r.comment || '')
                  .split('\n')[0]
                  .trim()
                  .slice(0, 140)
                return `[${r.severity || 'minor'} L${r.startLine || 1}] ${snippet}`
              })
            if (siblingHints.length > 0) issue.relatedHints = siblingHints
            if (
              typeof (review as any).remedy === 'string' &&
              (review as any).remedy.trim()
            ) {
              issue.remedyHint = (review as any).remedy.trim()
            }

            // Only attempt autofix for high-confidence critical/major issues, max 3 per review
            const llmConfidence = extractLLMConfidence(review.comment)
            const shouldAutofix =
              autofixCount < 3 &&
              llmConfidence > 0.95 &&
              ['performance', 'security', 'reliability'].includes(
                issue.category
              ) &&
              (issue.severity === 'critical' || issue.severity === 'major')

            if (shouldAutofix) {
              autofixCount++
              info(
                `[AUTOFIX] [${autofixCount}/3] Attempting AI patch for ${issue.category} issue in ${filename}:${review.startLine}`
              )

              const store = als.getStore()
              const workingDir = store?.workingDir || process.cwd()

              const autofixResult = await processIssueForAutofix(
                issue,
                {
                  filename,
                  startLine: review.startLine,
                  endLine: review.endLine
                },
                {
                  apiCheckout: new ApiCheckout(context, {
                    owner:
                      context.payload.pull_request?.head.repo.owner.login || '',
                    repo: context.payload.pull_request?.head.repo.name || '',
                    ref: context.payload.pull_request?.head.sha || '',
                    branch: context.payload.pull_request?.head.ref || ''
                  }),
                  enabledCategories: autofixableCategories,
                  maxSeverity: 'major',
                  dryRun: true
                },
                heavyBot,
                context // Use the context object directly
              )

              if (
                autofixResult.success &&
                autofixResult.patchResult?.patchedCode
              ) {
                // Extract the new code from the patch result
                const patch = autofixResult.patchResult
                const newCode = patch.patchedCode

                // Find what changed (the fixed function or lines)
                if (!patch.originalCode || !newCode) {
                  info(
                    `[AUTOFIX] Missing code in patch result for ${filename}:${review.startLine}`
                  )
                  continue
                }
                const originalLines = patch.originalCode.split('\n')
                const newLines = newCode.split('\n')

                // Create a suggestion representation for the fix
                // This extracts just the changed portion as a remedy
                const changedContent =
                  extractChangedContent(
                    originalLines,
                    newLines,
                    review.startLine,
                    review.endLine
                  ) ||
                  newLines
                    .slice(review.startLine - 1, review.endLine)
                    .join('\n')

                if (changedContent || newCode) {
                  info(
                    `[AUTOFIX] Successfully generated patch for ${filename}:${review.startLine}`
                  )
                    ; (review as any).remedy =
                      changedContent || 'Full function replacement'
                    ; (review as any).validationConfidence = 'partial'
                    ; (review as any).autoPREligible = true

                  // Collect for verified suggestions
                  const hasCollision = verifiedSuggestions.some(
                    s =>
                      s.filename === filename &&
                      ((review.startLine >= s.startLine &&
                        review.startLine <= s.endLine) ||
                        (review.endLine >= s.startLine &&
                          review.endLine <= s.endLine))
                  )

                  if (!hasCollision) {
                    verifiedSuggestions.push({
                      filename,
                      startLine: review.startLine,
                      endLine: review.endLine,
                      suggestion: changedContent,
                      astValid: true,
                      fullPatchedContent: newCode
                    })
                  }
                } else {
                  warning(
                    `[AUTOFIX] Could not extract changed content or new code from patch for ${filename}`
                  )
                    ; (review as any).remedyUnverified = true
                }
              } else {
                info(
                  `[AUTOFIX] Failed or not fixable: ${autofixResult.error || 'Unknown'}`
                )
                // Keep the original remedy if it exists, but mark as unverified
                if ((review as any).remedy) {
                  ; (review as any).remedyUnverified = true
                }
              }
            } else if ((review as any).remedy) {
              // Existing remedy path for non-autofixable issues - keep original behavior
              // Mark as unverified since we're not validating it now
              ; (review as any).remedyUnverified = true
            }

            // =============================================================================
            // SEMANTIC CONFIDENCE SCORING & ACTIONS
            // =============================================================================

            // Calculate semantic confidence combining all signals
            const parserConfidence = review.confidence || 'medium'
            const hasRemedy = !!(review as any).remedy
            const astValid = !(review as any).remedyUnverified
            const hasReviewIndicators =
              /\b(bug|issue|error|fix|problem|warning|critical|major|minor)\b/i.test(
                review.comment
              )

            const semanticConfidence = calculateSemanticConfidence(
              parserConfidence,
              llmConfidence,
              hasRemedy,
              astValid,
              hasReviewIndicators
            )

            // Record confidence metric
            recordParserMetric('strictParse', semanticConfidence)

            // CONFIDENCE-BASED ACTION: Handle low confidence reviews
            if (isCommentOnly(semanticConfidence)) {
              info(
                `Low confidence review for ${filename} - converting to collapsed suggestion`
              )
              recordConfidenceAction('commentOnly')

              // Mark as collapsed suggestion instead of skipping
              review.isCollapsed = true
              review.label = '⚪ Low Confidence Suggestion'
              review.confidence = 'low'

                // Do NOT mark as auto-PR eligible
                ; (review as any).autoPREligible = false
            } else {
              // CONFIDENCE-BASED ACTION: Check auto-PR eligibility with size guard
              let eligibleForAutoPR = isAutoPREligible(
                semanticConfidence,
                hasRemedy,
                astValid
              )

              // AUTO-PR SAFETY: Check change size
              if (eligibleForAutoPR) {
                const changeLines = review.endLine - review.startLine + 1
                if (changeLines > MAX_AUTO_PR_LINES) {
                  eligibleForAutoPR = false
                  review.autoPREligible = false
                  review.reason = `Change too large for safe auto-PR (${changeLines} > ${MAX_AUTO_PR_LINES} lines)`
                  info(
                    `Auto-PR blocked for ${filename}: change size ${changeLines} exceeds limit ${MAX_AUTO_PR_LINES}`
                  )
                } else {
                  info(
                    `Review eligible for auto-PR: ${filename} (confidence: ${semanticConfidence}, size: ${changeLines} lines)`
                  )
                  recordConfidenceAction('autoPR')
                  review.autoPREligible = true
                }
              }
            }

            // =============================================================================
            // IMPACT AWARENESS: Add downstream impact info to comment
            // =============================================================================

            let enhancedComment = review.comment

            // Add related-to-original-lines prefix if this review was moved to nearby lines
            if ((review as any).relatedToOriginalLines) {
              const orig = (review as any).relatedToOriginalLines
              enhancedComment = `> 💡 Related to nearby change (original lines ${orig.start}–${orig.end})\n\n${enhancedComment}`
            }

            // Add confidence badge
            enhancedComment = `**Confidence: ${semanticConfidence.toUpperCase()}** | ${enhancedComment}`

            // Add impact warning for high-severity issues
            if (semanticConfidence === 'high' && hasReviewIndicators) {
              const severityMatch = review.comment.match(
                /\b(critical|severe|security|bug|error)\b/i
              )
              if (severityMatch) {
                enhancedComment += `\n\n> ⚠️ **Impact Warning:** This ${severityMatch[0].toLowerCase()} may affect production stability or security. Prioritize fixing.`
              }
            }

            // Add remedy status
            if (hasRemedy) {
              if ((review as any).remedyUnverified) {
                enhancedComment += `\n\n> ⚠️ **Suggested fix requires manual review** (AST validation failed: ${(review as any).remedyError || 'Unknown error'
                  })`
              } else if (astValid) {
                enhancedComment += `\n\n> ✅ **Verified fix available** (${review.autoPREligible
                    ? 'Eligible for auto-PR'
                    : 'Apply manually'
                  })`
              }
            }

            // check for LGTM
            if (
              !options.reviewCommentLGTM &&
              (review.comment.includes('LGTM') ||
                review.comment.includes('looks good to me'))
            ) {
              lgtmCount += 1

              // Check if file looks like core infrastructure (likely should have issues)
              const suspiciousPatterns = [
                /auth/i,
                /security/i,
                /database/i,
                /engine/,
                /worker/,
                /queue/,
                /cache/,
                /middleware/
              ]
              const isSuspiciousFile = suspiciousPatterns.some(p =>
                p.test(filename)
              )

              if (isSuspiciousFile) {
                info(
                  `⚠️ SUSPICIOUS: ${filename} returned LGTM but should likely have issues`
                )

                // Force a low-confidence warning comment instead of silent LGTM
                const warningComment = `**⚠️ Suspicious LGTM**\n\nFile \`${filename}\` contains complex patterns (async, infrastructure, or core logic) but returned no issues. This may indicate: \n\n- Incomplete implementation detected\n- Missing imports or dependencies\n- Unhandled async operations\n- Potential runtime issues\n\n**Recommendation:** Manual review advised.`

                await commenter.bufferReviewComment(
                  filename,
                  patches[0]?.[0] || 1,
                  patches[0]?.[1] || 1,
                  warningComment
                )
                reviewCount += 1
              }

              continue
            }
            if (context.payload.pull_request == null) {
              warning('No pull request found, skipping.')
              continue
            }

            try {
              reviewCount += 1
              // CRITICAL: Check if this is an actual issue, not LGTM
              const isActualIssue =
                !review.comment.includes('LGTM') &&
                !review.comment.includes('looks good to me')
              if (isActualIssue) {
                issueCount++ // Only count actual issues
                filesWithIssues.add(filename)
                const sevKey = String(issueSeverity || review.severity || 'minor').toLowerCase()
                severityCounts[sevKey] = (severityCounts[sevKey] || 0) + 1
              }
              // Summary-only delivery: counted in issues but no inline comment
              if (
                review.delivery === 'summary' ||
                review.delivery === 'suppressed'
              ) {
                continue
              }
              // Extract remedy and validation status for beautiful formatting
              const remedy = (review as any).remedy
              const astValid = !(review as any).remedyUnverified
              const validationConfidence = (review as any).validationConfidence

              // TRUST: Validate line numbers against actual patch hunks
              const isValidRange = validateLineRange(
                review.startLine,
                review.endLine,
                batch
              )

              // Extract original code for diff display
              const originalCode = extractOriginalCode(
                fileContent,
                review.startLine,
                review.endLine
              )

              if (!isValidRange) {
                warning(
                  `⚠️ Invalid line range ${review.startLine}-${review.endLine} for ${filename}, falling back to file-level comment`
                )
                // Use first patch as anchor
                const [firstPatchStart, firstPatchEnd] = batch[0] || [1, 1]
                await commenter.bufferReviewComment(
                  filename,
                  firstPatchStart,
                  firstPatchEnd,
                  `**${enhancedComment.substring(
                    0,
                    100
                  )}...**\n\n> _Note: Original line numbers were out of patch range. Review attached to nearest valid location._`,
                  astValid,
                  remedy,
                  validationConfidence,
                  originalCode,
                  review.impact,
                  review.severity &&
                    review.type &&
                    review.title &&
                    review.description
                    ? {
                      severity: issueSeverity,
                      type: review.type,
                      title: review.title,
                      description: review.description,
                      confidence:
                        typeof (review as any).confidence === 'number'
                          ? (review as any).confidence
                          : undefined,
                      deterministic: Boolean((review as any).deterministic)
                    }
                    : undefined
                )
              } else {
                await commenter.bufferReviewComment(
                  filename,
                  review.startLine,
                  review.endLine,
                  enhancedComment,
                  astValid,
                  remedy,
                  validationConfidence,
                  originalCode,
                  review.impact,
                  review.severity &&
                    review.type &&
                    review.title &&
                    review.description
                    ? {
                      severity: issueSeverity,
                      type: review.type,
                      title: review.title,
                      description: review.description,
                      confidence:
                        typeof (review as any).confidence === 'number'
                          ? (review as any).confidence
                          : undefined,
                      deterministic: Boolean((review as any).deterministic)
                    }
                    : undefined
                )
              }
            } catch (e: any) {
              reviewsFailed.push(`${filename} comment failed (${e as string})`)
            }
          }

          const newFindings = filteredReviews
            .filter(r => r.severity && r.title)
            .map(r => `- [${r.severity}] ${r.title}${r.type ? ` (${r.type})` : ''}`)
            .join('\n')
          for (const r of filteredReviews) {
            if (r.startLine) coveredReviewLines.push({start: r.startLine, end: r.endLine || r.startLine})
          }
          if (newFindings) {
            previousFindings = capTailLines(
              previousFindings
                ? previousFindings + '\n' + newFindings
                : newFindings,
              2000
            )
          }
        } catch (e: any) {
          warning(
            `Failed to review: ${e as string}, skipping. backtrace: ${e.stack as string
            }`
          )
          reviewsFailed.push(`${filename} (${e as string})`)
        }
      }

      // Deterministic safety net: guarantee high-signal static security/SQL errors survive LLM LGTM or timeouts
      const guaranteedFindings = diffFilteredFindings.filter(
        f =>
          f.severity === 'error' &&
          f.line !== undefined &&
          f.rule &&
          /^(secret-|sql-rls|sql-migration-safety|sql-injection|sql-security-definer)/i.test(f.rule) &&
          !coveredReviewLines.some(r => f.line! >= r.start - 2 && f.line! <= r.end + 2)
      )
      for (const gf of guaranteedFindings.slice(0, 5)) {
        try {
          issueCount++
          severityCounts.critical = (severityCounts.critical || 0) + 1
          await commenter.bufferReviewComment(
            filename,
            gf.line!,
            gf.line!,
            `🔴 **${gf.rule}** *(deterministic check)*\n\n${gf.message}\n\n**Confidence:** High (100%)`,
            undefined,
            undefined,
            'strong',
            undefined,
            'Deterministic static analysis finding — verify and remediate before merging.',
            {
              severity: 'critical',
              type: 'security',
              title: gf.rule || 'static-finding',
              description: gf.message,
              confidence: 1,
              deterministic: true
            }
          )
        } catch {
          // ignore comment buffer failure
        }
      }
    }

    // Prioritize highest-risk files first when maxFiles caps a large PR
    const prioritizedFiles = [...filesAndChangesReview].sort((a, b) => {
      const scoreA = scoreFileRisk(a[0], a[2] || '')
      const scoreB = scoreFileRisk(b[0], b[2] || '')
      return scoreB - scoreA
    })

    const effectiveMaxFiles =
      tierLimits.maxFiles > 0 && options.maxFiles > 0
        ? Math.min(options.maxFiles, tierLimits.maxFiles)
        : tierLimits.maxFiles > 0
          ? tierLimits.maxFiles
          : options.maxFiles

    const reviewPromises = []
    for (const [filename, fileContent, fileDiff, patches] of prioritizedFiles) {
      if (effectiveMaxFiles <= 0 || reviewPromises.length < effectiveMaxFiles) {
        reviewPromises.push(
          aiConcurrencyLimit(async () => {
            await doReview(
              filename,
              fileContent,
              fileDiff,
              patches,
              project,
              verifiedSuggestions
            )
          })
        )
      } else {
        skippedFiles.push(filename)
      }
    }

    await Promise.all(reviewPromises)

    // REMOVED: Automatic auto-fix PR creation
    // Auto-fix PRs are now only created via explicit !prix fix command
    // See: https://github.com/.../prix-ai/issues/XXX

    const affectedFiles =
      filesWithIssues.size > 0
        ? Array.from(filesWithIssues)
        : filesAndChanges.map(([filename]) => filename)

    const severitySummary = (['critical', 'major', 'minor', 'info'] as const)
      .filter(level => (severityCounts[level] || 0) > 0)
      .map(level => `${severityCounts[level]} ${level}`)
      .join(' · ')
    const reviewedCount = Math.max(0, filesAndChangesReview.length - skippedFiles.length)
    statusMsg += `
${reviewsFailed.length > 0
        ? `<details>
<summary>Files not reviewed due to errors (${reviewsFailed.length})</summary>

* ${reviewsFailed.join('\n* ')}

</details>
`
        : ''
      }
${skippedFiles.length > 0
        ? `<details>
<summary>Files skipped due to ${tierLimits.isFreeTier ? 'free-tier ' : ''}PR size/batch limits (${skippedFiles.length})</summary>

* ${skippedFiles.join('\n* ')}

${tierLimits.isFreeTier ? 'Upgrade to Starter or Pro for full large-PR coverage → https://www.prixai.xyz/dashboard/settings/billing' : ''}
</details>
`
        : ''
      }
${reviewsSkipped.length > 0
        ? `<details>
<summary>Files skipped from review due to trivial changes (${reviewsSkipped.length
        })</summary>

* ${reviewsSkipped.join('\n* ')}

</details>
`
        : ''
      }
### ⚠️ Issues detected: ${issueCount > 0 ? issueCount : 'None'}

- Reviewed **${reviewedCount}** file${reviewedCount === 1 ? '' : 's'}${skippedFiles.length > 0 ? ` (${skippedFiles.length} skipped by limits)` : ''}${reviewsFailed.length > 0 ? ` · ${reviewsFailed.length} failed` : ''}
${issueCount > 0
        ? `- Severity breakdown: ${severitySummary || 'unclassified'} (counts include findings before follow-up and suppression filters).`
        : '- No issues found'
      }
${lgtmCount > 0
        ? `- ${lgtmCount} file${lgtmCount === 1 ? '' : 's'} look good`
        : ''
      }

---

${reviewCount > 0
        ? `### 🛠 Fix all issues instantly

${affectedFiles
          .slice(0, 5)
          .map(filename => `- \`${filename}\``)
          .join('\n')}


---

`
        : ''
      }### 📂 Files affected
${affectedFiles.map(filename => `- \`${filename}\``).join('\n')}

---
`
    // add existing_commit_ids_block with latest head sha
    statusMsg += `\n${commenter.addReviewedCommitId(
      existingCommitIdsBlock,
      context.payload.pull_request.head.sha
    )}`

    // post the review (summary + comments)
    // Add dynamic CTA based on auto-fix quota
    const repoFullName = `${context.payload.repository.owner.login}/${context.payload.repository.name}`
    const canFix=await hasAutoFixQuota(context.payload.repository.owner.id,repoFullName,context.payload.repository.private)
    if(canFix){
      statusMsg += `\n\n---\n\n💡 Use \`!prix fix\` to automatically generate fixes for the issues above.`
    }

    const prNumber = getSafePRNumber(context)
    if (prNumber === null) {
      error('Cannot determine PR number for review submission')
      return { verifiedSuggestions }
    }

    if (issueCount === 0) {
      if (parserFailureCount > 0 || emptyResponseCount > 0) {
        await commenter.submitReview(
          prNumber,
          commits[commits.length - 1].sha,
          buildParserFailedMsg(
            filesAndChanges,
            parserFailureCount + emptyResponseCount,
            reviewsSkipped,
            emptyResponseCount
          )
        )
      } else {
        await commenter.submitReview(
          prNumber,
          commits[commits.length - 1].sha,
          buildNoIssuesMsg(filesAndChanges, reviewsSkipped)
        )
      }

      // Post lightweight recommendations after main review to avoid race condition
      if (lightweightRecommendations.length > 0) {
        for (const recommendation of lightweightRecommendations) {
          await commenter.comment(
            recommendation,
            'OPTIMIZATION_RECOMMENDATION',
            'create'
          )
        }
        info(
          `Posted ${lightweightRecommendations.length} lightweight recommendation(s) after review completion`
        )
      }

      return { verifiedSuggestions }
    }

    await commenter.submitReview(
      prNumber,
      commits[commits.length - 1].sha,
      statusMsg
    )

    // Post lightweight recommendations after main review to avoid race condition
    if (lightweightRecommendations.length > 0) {
      for (const recommendation of lightweightRecommendations) {
        await commenter.comment(
          recommendation,
          'OPTIMIZATION_RECOMMENDATION',
          'create'
        )
      }
      info(
        `Posted ${lightweightRecommendations.length} lightweight recommendation(s) after review completion`
      )
    }

    return { verifiedSuggestions }
  }

  // Safety return for any code paths that don't reach the above returns
  return { verifiedSuggestions }
}

type Confidence = 'high' | 'medium' | 'low'

type DeliveryAction = 'inline' | 'summary' | 'collapsed' | 'suppressed'

interface Review {
  startLine: number
  endLine: number
  comment: string
  severity?: string
  type?: string
  title?: string
  description?: string
  remedy?: string
  impact?: string
  confidence?: Confidence
  isRawFallback?: boolean
  isCollapsed?: boolean
  label?: string
  autoPREligible?: boolean
  reason?: string
  relatedToOriginalLines?: { start: number; end: number }
  delivery?: DeliveryAction
  suppressionRuleId?: string
  framework?: string
}

// =============================================================================
// RAW RESPONSE FORMATTING
// =============================================================================

/**
 * Format raw LLM response for clean UX
 * - Removes empty lines
 * - Truncates to max lines
 * - Adds visual indicator
 */
const formatRawResponse = (response: string, maxLines = 10): string => {
  const nonEmpty = normalizeNewlines(response)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  const kept = nonEmpty.slice(0, maxLines)
  if (nonEmpty.length > maxLines) {
    kept.push('... (truncated)')
  }
  return smartTruncateText(kept.join('\n'), 1500, '\n... (truncated)')
}

/**
 * Parse AI review response using STRUCTURED OUTPUTS
 * Uses JSON schema validation with fallback to legacy regex parsing
 */
function parseReview(
  response: string,
  patches: Array<[number, number, string]>,
  _debug = false,
  filename = '',
  rawPatch = ''
): { reviews: Review[]; parserFailed: boolean } {
  // CRITICAL: Add null check to prevent substring error
  if (!response) {
    warning('Parser: Null response received')
    return { reviews: [], parserFailed: false }
  }

  // DEBUG: Log raw response at debug level (enable with LOG_LEVEL=debug)
  debug(
    `RAW AI RESPONSE:\n${response.substring(0, 2000)}${response.length > 2000 ? '...' : ''
    }`
  )

  // Handle LGTM/no-issues case
  const normalizedResponse = response.trim().toLowerCase()
  const hasJsonObject = response.includes('{') && response.includes('}')
  if (
    response.trim() === '' ||
    (!hasJsonObject &&
      (normalizedResponse === 'lgtm' ||
        normalizedResponse.includes('lgtm!') ||
        normalizedResponse.includes('no issues') ||
        normalizedResponse.includes('looks good')))
  ) {
    info('Parser: No issues found (LGTM or empty)')
    recordParserMetric(normalizedResponse.includes('lgtm') ? 'lgtm' : 'empty')
    return { reviews: [], parserFailed: false }
  }

  // Try structured JSON parsing first
  const structuredResult = parseStructuredResponse(response)

  if (structuredResult.success && structuredResult.data) {
    info('Parser: Structured JSON parsing successful')
    recordParserMetric(
      'strictParse',
      structuredResult.data.confidence >= 0.8 ? 'high' : 'medium'
    )

    const reviews: Review[] = []

    for (const issue of structuredResult.data.issues) {
      // Framework-aware false positive filter (replaces inline noise filter)
      const filterResult = filterFrameworkFalsePositives(
        {
          title: issue.title,
          severity: issue.severity,
          type: issue.type,
          confidence: issue.confidence
        },
        filename,
        patches
      )
      let deliveryForIssue: DeliveryAction | undefined
      if (filterResult.action === 'suppress') {
        debug(
          `Suppressed by rule ${filterResult.ruleId}: ${issue.title} in ${filename}`
        )
        continue
      }
      if (filterResult.action === 'collapse') {
        issue.confidence = 0
      }
      if (filterResult.action === 'summary_only') {
        issue.confidence = 0
        deliveryForIssue = 'summary'
      }
      if (filterResult.confidenceOverride != null) {
        issue.confidence = filterResult.confidenceOverride
      }

      // Deterministic line-anchor snapper: eliminate LLM line-pin drift using verbatim evidence
      let startLine = issue.startLine
      let endLine = issue.endLine
      if (rawPatch) {
        const snapped = snapLineToDiffEvidence(
          rawPatch,
          startLine,
          endLine,
          issue.evidence,
          `${issue.title || ''} ${issue.description || ''}`
        )
        if (snapped.snapped) {
          debug(`Snapped line anchor in ${filename}: L${startLine} -> L${snapped.startLine}`)
          startLine = snapped.startLine
          endLine = snapped.endLine
        } else if (snapped.evidenceMissing && typeof issue.confidence === 'number') {
          issue.confidence = Math.min(issue.confidence, 0.45)
        }
      }
      let bestPatchStartLine = -1
      let bestPatchEndLine = -1
      let maxIntersection = 0
      let withinPatch = false

      for (const [patchStart, patchEnd] of patches) {
        const intersectionStart = Math.max(startLine, patchStart)
        const intersectionEnd = Math.min(endLine, patchEnd)
        const intersectionLength = Math.max(
          0,
          intersectionEnd - intersectionStart + 1
        )

        if (intersectionLength > maxIntersection) {
          maxIntersection = intersectionLength
          bestPatchStartLine = patchStart
          bestPatchEndLine = patchEnd
          withinPatch = intersectionLength === endLine - startLine + 1
        }

        if (withinPatch) break
      }

      if (!withinPatch && bestPatchStartLine !== -1) {
        startLine = bestPatchStartLine
        endLine = bestPatchEndLine
      } else if (!withinPatch) {
        info(`Skipping issue outside patch: lines ${startLine}-${endLine}`)
        continue
      }

      // Build review from structured issue
      const review: Review = {
        startLine,
        endLine,
        comment: renderReviewComment(issue, {
          astValid: true,
          remedy: issue.fix,
          skipImpact: true
        }),
        severity: issue.severity,
        type: issue.type,
        title: issue.title,
        description: issue.description,
        impact: issue.impact,
        delivery: deliveryForIssue,
        confidence:
          issue.confidence >= 0.85
            ? 'high'
            : issue.confidence >= 0.5
              ? 'medium'
              : 'low'
      }

      if (issue.fix) {
        ; (review as Review & { remedy?: string }).remedy = issue.fix
      }

      reviews.push(review)
      debug(`Stored structured issue: ${issue.title} (${issue.severity})`)
    }

    const summary = `Parser: Extracted ${reviews.length} structured review(s)`
    info(summary)
    return { reviews, parserFailed: false }
  }

  // FAIL FAST: No more legacy regex fallback for review diffs
  info('Parser: Structured parsing failed or returned no data')
  return { reviews: [], parserFailed: structuredResult.parserFailed ?? true }
}

/**
 * Safe validation - only AST analysis, NO code execution.
 * Replaces runCIFeedback which executed LLM-generated code (RCE risk).
 */
const runCIFeedback = async (
  filename: string,
  remedy: string,
  startLine: number,
  endLine: number,
  project: Project,
  originalContent?: string
): Promise<string> => {
  // SECURITY FIX: Only perform AST validation, never execute LLM-generated code
  // Previously this function wrote remedy to disk and executed linters/compilers (RCE risk)

  if (remedy === '') return ''

  // Only validate TypeScript/JavaScript via AST
  if (!filename.endsWith('.ts') && !filename.endsWith('.js')) {
    return '' // Skip non-TS/JS files - rely on AST validation in validateRemedyAST
  }

  try {
    const mergedContent = originalContent
      ? applyFixToFile(originalContent, remedy, startLine, endLine)
      : remedy

    const tempFile = `__ci_check_${Date.now()}_${path.basename(filename)}`
    let sourceFile: any = null

    try {
      sourceFile = project.createSourceFile(tempFile, mergedContent, {
        overwrite: true
      })
      const diagnostics = sourceFile.getPreEmitDiagnostics()

      // Only report syntax errors - not type errors (might be missing context)
      const syntaxErrors = diagnostics.filter((d: any) => {
        const code = d.getCode()
        // Syntax-only error codes
        return [
          1002, 1005, 1009, 1014, 1110, 1126, 1160, 1161, 1185, 1434, 1704, 1803
        ].includes(code)
      })

      if (syntaxErrors.length > 0) {
        const msgs = syntaxErrors
          .slice(0, 2)
          .map((d: any) => d.getMessageText())
        return `❌ Syntax error: ${msgs.join('; ')}`
      }

      return '✅ AST validation passed'
    } finally {
      if (sourceFile) {
        try {
          project.removeSourceFile(sourceFile)
        } catch (_) { }
      }
    }
  } catch (e: any) {
    return `❌ Validation error: ${e.message}`
  }
}

export const run = async (
  probotContext: any,
  options: Options,
  prompts: Prompts,
  plan?: string,
  forceOversizeReview?: boolean
): Promise<{
  verifiedSuggestions: VerifiedSuggestion[]
  skipped?: boolean
  skipReason?: string
  metrics?: {
    operationType: 'review'
    modelUsed: string
    tokensUsed: number
    costUsd: number
    durationMs: number
  }
}> => {
  // Setup logger shim using context.log
  info = (msg: string) => probotContext.log.info(msg)
  warning = (msg: string) => probotContext.log.warn(msg)
  error = (msg: string) => probotContext.log.error(msg)

  // ELITE: Start review timing
  const runStartedAt = Date.now()
  startReviewTimer()

  // global 'context' and 'repo' are now Proxy objects linked to ALS
  setCommenterContext(probotContext)

  // Initialize bots
  const lightAIOptions = new AIOptions(
    options.lightModel,
    options.lightTokenLimits
  )
  const heavyAIOptions = new AIOptions(
    options.heavyModel,
    options.heavyTokenLimits
  )

  const lightBot = new Bot(options, lightAIOptions)
  const heavyBot = new Bot(options, heavyAIOptions)

  const prNumber = getSafePRNumber(probotContext)
  if (prNumber === null) {
    probotContext.log.error('Cannot determine PR number for audit')
    return { verifiedSuggestions: [], skipped:true }
  }

  probotContext.log.info(`PRIX Audit starting for PR #${prNumber}`)

  try {
    const result = await codeReview(
      lightBot,
      heavyBot,
      options,
      prompts,
      plan,
      forceOversizeReview
    )
    const lightUsage = lightBot.getCumulativeUsage()
    const heavyUsage = heavyBot.getCumulativeUsage()
    const meter=als.getStore()?.meter
    const tokensUsed=meter?.tokens??(lightUsage.totalTokens+heavyUsage.totalTokens)
    const costUsd=meter?.cost??(lightUsage.costUsd+heavyUsage.costUsd)
    const modelUsed=meter?.model||heavyUsage.model||lightUsage.model
    const durationMs = Date.now() - runStartedAt

    probotContext.log.info(
      `PRIX Audit completed for PR #${prNumber} (tokens=${tokensUsed}, cost=${costUsd.toFixed(6)}, model=${modelUsed}, ${durationMs}ms)`
    )
    return {
      ...result,
      metrics: {
        operationType: 'review',
        modelUsed,
        tokensUsed,
        costUsd,
        durationMs
      }
    }
  } catch (err: any) {
    probotContext.log.error(`PRIX Audit failed: ${err.message}`)
    throw err
  }
}

// Fallback return for error cases
const emptyResult = { verifiedSuggestions: [] }

/**
 * Smart Context Extraction: Extracts only the relevant parts of a large file.
 * Includes imports, hunk windows, and parent scope headers.
 */
const getFileContext = (
  filename: string,
  fileContent: string,
  patches: Array<[number, number, string]>,
  project: Project,
  maxContextTokens = 4000
): string => {
  if (!fileContent) return ''
  const lines = normalizeNewlines(fileContent).split('\n')
  const contextLines = new Set<number>()

  // 1. Keep imports and global declarations (top of file)
  for (let i = 0; i < Math.min(lines.length, 100); i++) {
    const trimmed = lines[i].trim()
    if (
      trimmed.startsWith('import') ||
      trimmed.startsWith('const') ||
      trimmed.startsWith('let') ||
      trimmed.startsWith('var') ||
      trimmed.startsWith('require')
    ) {
      contextLines.add(i)
    }
  }

  // 2. Keep lines around hunks and parent scope
  for (const [start, end] of patches) {
    // Window around hunk
    for (
      let i = Math.max(0, start - 21);
      i < Math.min(lines.length, end + 20);
      i++
    ) {
      contextLines.add(i)
    }
  }

  // 3. Parent Scope Detection (TS/JS specific)
  try {
    const ext = filename.split('.').pop()
    if (ext === 'ts' || ext === 'js' || ext === 'tsx' || ext === 'jsx') {
      const sourceFile =
        project.getSourceFile(filename) ||
        project.createSourceFile(filename, fileContent, { overwrite: true })

      for (const [start, end] of patches) {
        const safeStart = clampLine(start, lines.length)
        const node = sourceFile.getDescendantAtPos(
          sourceFile.compilerNode.getPositionOfLineAndCharacter(safeStart - 1, 0)
        )
        if (node) {
          const parent = node.getFirstAncestor(
            a =>
              a.getKind() === SyntaxKind.FunctionDeclaration ||
              a.getKind() === SyntaxKind.MethodDeclaration ||
              a.getKind() === SyntaxKind.ClassDeclaration ||
              a.getKind() === SyntaxKind.InterfaceDeclaration
          )
          if (parent) {
            const pStart = Math.max(0, parent.getStartLineNumber() - 1)
            const pEnd = Math.min(lines.length - 1, parent.getEndLineNumber() - 1)
            if (pEnd - pStart <= 60) {
              for (let i = pStart; i <= pEnd; i++) {
                contextLines.add(i)
              }
            } else {
              for (let i = pStart; i < Math.min(pStart + 12, lines.length); i++) {
                contextLines.add(i)
              }
              for (let i = Math.max(pStart + 12, pEnd - 5); i <= pEnd; i++) {
                contextLines.add(i)
              }
            }
          }
        }
      }
    }
  } catch (e) {
    info(`Parent scope detection failed for ${filename}: ${e}`)
  }

  // 4. Assemble condensed file with token budget cap (B6 Fix)
  let condensed = ''
  let lastLine = -1
  let tokenCount = 0
  const sortedLines = Array.from(contextLines).sort((a, b) => a - b)

  for (const lineIndex of sortedLines) {
    const lineText = `${lineIndex + 1}: ${lines[lineIndex]}\n`
    const lineTokens = getTokenCount(lineText)

    if (tokenCount + lineTokens > maxContextTokens) {
      condensed += `\n... [context truncated at ${maxContextTokens} token budget] ...\n`
      break
    }

    if (lastLine !== -1 && lineIndex > lastLine + 1) {
      condensed += `\n... [lines ${lastLine + 2} to ${lineIndex} hidden] ...\n`
    }
    condensed += lineText
    tokenCount += lineTokens
    lastLine = lineIndex
  }

  if (lastLine < lines.length - 1 && tokenCount <= maxContextTokens) {
    condensed += `\n... [lines ${lastLine + 2} to ${lines.length} hidden] ...\n`
  }

  return condensed
}
