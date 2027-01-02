import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {join, resolve} from 'path'
import {tmpdir} from 'os'
import {Options, AIOptions} from '../options'
import {als} from '../context'
import {setOctokit} from '../octokit'
import {Sentry} from '../monitoring/sentry'
import {trackEvent, trackError} from '../analytics/events'
import {verifyEligibility, admit} from '../eligibility'
import {parseExistingReviewContext} from '../review/comment-parser'
import {createRemedyPR, type VerifiedSuggestion} from '../review/remedy-pr'
import {isGeneratedFile} from '../generated-filter'
import {detectLanguageFromFilename} from '../autofix/api-context-extractor'
import {ApiCheckout} from '../api-checkout'
import {Bot, AllModelsFailedError} from '../bot'
import {prixSpawn} from '../utils'
import {
  parseReviewToIssue,
  extractChangedContent,
  processIssueForAutofix
} from '../autofix'
import {
  assertLedgerInvariant,
  buildLedgerSummary,
  captureBaselineTestState,
  classifyConfidenceLevel,
  classifyFailureReason,
  detectBreakingOrIntentionalChange,
  detectPartialFollowupNote,
  detectTestRunner,
  findUncalledAddedHelpers,
  isLanguageRelevantForRunner,
  renderLedgerMarkdown,
  runClassSpecificPostChecks,
  runSyntaxGate,
  runTestGate,
  verifyPatchTargetsLocation,
  type BaselineTestState,
  type LedgerEntry,
  type LedgerSummary
} from '../autofix/safety-gate'
import {type ParsedCommand} from '../command-parser'
import {getPRContext} from './state'

export interface ChunkedFixResult {
  ledger: LedgerSummary
  committedSuggestions: VerifiedSuggestion[]
  commitCount: number
}

function makeDiskCheckout(workingDir: string, base: ApiCheckout): ApiCheckout {
  const shim: ApiCheckout = Object.create(base)
  shim.getFile = async (filename: string) => {
    const abs = resolve(workingDir, filename)
    if (!existsSync(abs)) {
      throw new Error(`File not found: ${filename}`)
    }
    const content = readFileSync(abs, 'utf8')
    return {
      path: filename,
      content,
      sha: 'local-working-tree',
      encoding: 'utf8'
    }
  }
  return shim
}

function restoreWorkingFile(absFile: string, originalContent: string): void {
  try {
    writeFileSync(absFile, originalContent, 'utf8')
  } catch {
    // ignore restore failure; git reset handles tracked files
  }
}

function safeRevertToHead(workingDir: string, headBefore: string): void {
  if (!headBefore) return
  prixSpawn('git', ['reset', '--hard', headBefore], {cwd: workingDir})
}

/**
 * Execute chunked per-finding autofix inside workingDir:
 * - Decouples confidence from severity (deterministic Minor bugs run by default)
 * - Breaks out intentional/breaking changes as `needs_human`
 * - Applies 1 patch per finding in its own atomic commit
 * - Runs syntax, class-specific post-check, and test gates
 * - Auto-reverts and retries once with gate error output on failure
 * - Enforces 100% ledger invariant: fixed + partial + needs_human + skipped == total
 */
export async function runChunkedAutofix(params: {
  workingDir: string
  suggestions: VerifiedSuggestion[]
  summaryContext: string
  summaryTotalFindings?: number
  mode: 'default' | 'all'
  llmClient: any
  baseCheckout: ApiCheckout
  timeoutMs?: number
}): Promise<ChunkedFixResult> {
  const {
    workingDir,
    suggestions,
    summaryContext,
    summaryTotalFindings,
    mode,
    llmClient,
    baseCheckout,
    timeoutMs
  } = params

  const diskCheckout = makeDiskCheckout(workingDir, baseCheckout)
  const testRunner = detectTestRunner(workingDir)
  let baselineTests: BaselineTestState | undefined
  if (
    testRunner &&
    suggestions.some(s =>
      isLanguageRelevantForRunner(detectLanguageFromFilename(s.filename), testRunner)
    )
  ) {
    baselineTests = captureBaselineTestState(workingDir, testRunner)
  }
  const entries: LedgerEntry[] = []
  const committedSuggestions: VerifiedSuggestion[] = []
  let commitCount = 0

  const suggestionsByFile = new Map<string, VerifiedSuggestion[]>()
  for (const s of suggestions) {
    const list = suggestionsByFile.get(s.filename) || []
    list.push(s)
    suggestionsByFile.set(s.filename, list)
  }

  for (let idx = 0; idx < suggestions.length; idx++) {
    const suggestion = suggestions[idx]
    const rawDesc = suggestion.description || 'Fix this issue'
    let title = suggestion.title?.trim() || ''
    if (!title) {
      const colonIdx = rawDesc.indexOf(':')
      title = (colonIdx > 0 ? rawDesc.slice(0, colonIdx) : rawDesc)
        .split('\n')[0]
        .trim() || 'Fix needed'
    }
    const severity: LedgerEntry['severity'] =
      suggestion.severity === 'critical' ||
      suggestion.severity === 'major' ||
      suggestion.severity === 'minor' ||
      suggestion.severity === 'info'
        ? suggestion.severity
        : 'minor'
    const confidence =
      typeof suggestion.confidence === 'number' &&
      Number.isFinite(suggestion.confidence)
        ? suggestion.confidence
        : suggestion.deterministic
          ? 1
          : 0.5
    const confidenceLabel = classifyConfidenceLevel(
      confidence,
      suggestion.deterministic
    )
    const entryId = `${idx + 1}`

    // 1. Never patch generated files
    if (isGeneratedFile(suggestion.filename)) {
      entries.push({
        id: entryId,
        filename: suggestion.filename,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        severity,
        confidence,
        confidenceLabel,
        title,
        status: 'skipped',
        reason: 'generated_file'
      })
      continue
    }

    // 2. Intentional / breaking contract changes -> needs_human (never auto-revert author PR)
    const breakingCheck = detectBreakingOrIntentionalChange(title, rawDesc)
    if (breakingCheck.needsHuman) {
      entries.push({
        id: entryId,
        filename: suggestion.filename,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        severity,
        confidence,
        confidenceLabel,
        title,
        status: 'needs_human',
        reason: breakingCheck.reason || 'ambiguous_contract',
        suggestionNote: breakingCheck.suggestion
      })
      continue
    }

    // 3. Default mode fixes only high-confidence findings (across critical/major/minor).
    //    `--all` mode also attempts medium/low-confidence findings (in a Draft PR).
    if (mode === 'default' && confidenceLabel !== 'high') {
      entries.push({
        id: entryId,
        filename: suggestion.filename,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        severity,
        confidence,
        confidenceLabel,
        title,
        status: 'skipped',
        reason: 'low_confidence',
        suggestionNote: `confidence=${confidenceLabel} (${Math.round(confidence * 100)}%) — run !prix fix --all`
      })
      continue
    }

    const absFile = resolve(workingDir, suggestion.filename)
    if (!existsSync(absFile)) {
      entries.push({
        id: entryId,
        filename: suggestion.filename,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        severity,
        confidence,
        confidenceLabel,
        title,
        status: 'skipped',
        reason: 'file_not_found'
      })
      continue
    }

    const language = detectLanguageFromFilename(suggestion.filename)
    const siblingHints = (suggestionsByFile.get(suggestion.filename) || [])
      .filter(s => s !== suggestion)
      .slice(0, 6)
      .map(s => {
        const line = (s.description || '').split('\n')[0].trim().slice(0, 140)
        return `[${s.severity || 'minor'} L${s.startLine}] ${line}`
      })

    const issue = parseReviewToIssue(
      title,
      rawDesc,
      severity,
      suggestion.filename,
      suggestion.startLine,
      suggestion.endLine
    )
    if (siblingHints.length > 0) issue.relatedHints = siblingHints
    if (suggestion.remedy && suggestion.remedy.trim()) {
      issue.remedyHint = suggestion.remedy.trim()
    }
    if (summaryContext) issue.summaryContext = summaryContext

    const headRes = prixSpawn('git', ['rev-parse', 'HEAD'], {cwd: workingDir})
    const headBefore = headRes.status === 0 ? (headRes.stdout || '').trim() : ''
    const originalFileContent = readFileSync(absFile, 'utf8')

    let lastFailureReason = 'patch_failed'
    let lastErrorDetail = ''
    let retryFeedback: string | undefined
    let succeeded = false

    // Attempt 0 (initial) + Attempt 1 (retry once with exact error output)
    for (let attempt = 0; attempt < 2; attempt++) {
      const attemptIssue = retryFeedback
        ? {...issue, retryFeedback}
        : {...issue}

      // Ensure working file starts clean at originalFileContent on every attempt
      restoreWorkingFile(absFile, originalFileContent)

      let result
      try {
        result = await processIssueForAutofix(
          attemptIssue,
          {
            filename: suggestion.filename,
            startLine: suggestion.startLine,
            endLine: suggestion.endLine
          },
          {
            apiCheckout: diskCheckout,
            enabledCategories: [
              'performance',
              'security',
              'reliability',
              'syntax',
              'logic',
              'api'
            ],
            maxSeverity: 'major',
            dryRun: true,
            timeoutMs
          },
          llmClient
        )
      } catch (err: any) {
        lastErrorDetail = String(err?.message || err)
        lastFailureReason = classifyFailureReason(lastErrorDetail)
        retryFeedback = lastErrorDetail
        continue
      }

      if (
        !result.success ||
        !result.patchResult?.patchedCode
      ) {
        lastErrorDetail = result.error || 'Patch generation failed'
        lastFailureReason = classifyFailureReason(lastErrorDetail)
        retryFeedback =
          lastFailureReason === 'duplicate_symbol'
            ? `${lastErrorDetail}. Replace the existing function IN-PLACE using SEARCH/REPLACE — include the existing function signature line inside <<<<<<< SEARCH so it is not duplicated.`
            : lastErrorDetail
        continue
      }

      const patchedCode = result.patchResult.patchedCode

      // Gate 1: Class-specific deterministic post-checks
      const postCheck = runClassSpecificPostChecks(
        title,
        rawDesc,
        originalFileContent,
        patchedCode,
        language
      )
      if (!postCheck.passed) {
        lastErrorDetail = postCheck.failures.join(' ')
        lastFailureReason = 'failed_validation'
        retryFeedback = lastErrorDetail
        continue
      }

      // Gate 1b: Target locality — reject patches that edited an unrelated function/region
      const locality = verifyPatchTargetsLocation(
        originalFileContent,
        patchedCode,
        suggestion.startLine,
        suggestion.endLine,
        {containingFunction: result.containingFunctionRange}
      )
      if (!locality.passed) {
        lastErrorDetail = locality.reason || 'Off-target patch'
        lastFailureReason = 'failed_validation'
        retryFeedback = `${lastErrorDetail}. ONLY edit lines around L${suggestion.startLine}${result.containingFunctionRange?.name ? ` inside \`${result.containingFunctionRange.name}\`` : ''}.`
        continue
      }

      // Gate 1c: Dead helper check — reject newly added helper functions that are never called
      const uncalledHelpers = findUncalledAddedHelpers(
        originalFileContent,
        patchedCode,
        language
      )
      if (uncalledHelpers.length > 0) {
        lastErrorDetail = `Patch added helper(s) ${uncalledHelpers.map(h => `\`${h}\``).join(', ')} without calling them at the target site`
        lastFailureReason = 'failed_validation'
        retryFeedback = `${lastErrorDetail}. Either call the helper where the bug occurs or fix the buggy expression directly inline.`
        continue
      }

      // Write patched file to disk so native syntax/test gates validate real file
      writeFileSync(absFile, patchedCode, 'utf8')

      // Gate 2: Syntax / AST / compiler / baseline-relative TS typecheck
      const syntaxGate = runSyntaxGate(
        workingDir,
        suggestion.filename,
        patchedCode,
        language,
        originalFileContent
      )
      if (!syntaxGate.passed) {
        restoreWorkingFile(absFile, originalFileContent)
        lastErrorDetail = `[${syntaxGate.tool}] ${syntaxGate.error || 'Syntax error'}`
        lastFailureReason = 'syntax_error'
        retryFeedback = lastErrorDetail
        continue
      }

      // Gate 3: Existing test suite (baseline-relative; skips unrelated languages)
      const testGate = runTestGate(workingDir, testRunner, {
        baseline: baselineTests,
        language
      })
      if (!testGate.passed) {
        restoreWorkingFile(absFile, originalFileContent)
        lastErrorDetail = `[${testGate.tool}] ${testGate.error || 'Tests failed'}`
        lastFailureReason = 'test_failed'
        retryFeedback = lastErrorDetail
        continue
      }

      // Commit this single finding atomically
      prixSpawn('git', ['add', '--', suggestion.filename], {cwd: workingDir})
      const statusCheck = prixSpawn('git', ['status', '--porcelain'], {
        cwd: workingDir
      })
      if (!(statusCheck.stdout || '').trim()) {
        restoreWorkingFile(absFile, originalFileContent)
        lastErrorDetail = 'Patch produced no git diff'
        lastFailureReason = 'failed_validation'
        retryFeedback = lastErrorDetail
        continue
      }

      const shortTitle = title.replace(/\s+/g, ' ').slice(0, 64)
      const commitMsg = `[PRIX FIX] (${severity}) ${shortTitle} (${suggestion.filename}:${suggestion.startLine})`
      const commitRes = prixSpawn('git', ['commit', '-m', commitMsg], {
        cwd: workingDir
      })
      if (commitRes.status !== 0) {
        safeRevertToHead(workingDir, headBefore)
        restoreWorkingFile(absFile, originalFileContent)
        lastErrorDetail = (commitRes.stderr || commitRes.stdout || 'git commit failed').trim()
        lastFailureReason = 'patch_failed'
        retryFeedback = lastErrorDetail
        continue
      }

      const shaRes = prixSpawn('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: workingDir
      })
      const commitSha = shaRes.status === 0 ? (shaRes.stdout || '').trim() : undefined

      const originalLines = originalFileContent.split('\n')
      const newLines = patchedCode.split('\n')
      const changedContent =
        extractChangedContent(
          originalLines,
          newLines,
          suggestion.startLine,
          suggestion.endLine,
          result.llmResponse
        ) || ''

      committedSuggestions.push({
        ...suggestion,
        startLine: result.patchResult.appliedStartLine || suggestion.startLine,
        endLine: result.patchResult.appliedEndLine || suggestion.endLine,
        remedy: changedContent,
        astValid: true,
        validationConfidence:
          result.patchResult.validationConfidence === 'strong'
            ? 'strong'
            : testGate.ran
              ? 'strong'
              : 'partial'
      })
      commitCount++

      const partialNote = detectPartialFollowupNote(
        title,
        rawDesc,
        originalFileContent,
        result.patchResult.patchedCode
      )
      const gatesLabel = [
        syntaxGate.tool,
        ...(postCheck.appliedRules.length > 0 ? postCheck.appliedRules : []),
        ...(testGate.ran ? [testGate.tool] : [])
      ].join(', ')

      entries.push({
        id: entryId,
        filename: suggestion.filename,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        severity,
        confidence,
        confidenceLabel,
        title,
        status: partialNote ? 'partial' : 'fixed',
        commitSha,
        gateNote: partialNote
          ? `${partialNote} (passed: ${gatesLabel})`
          : `passed: ${gatesLabel}${attempt > 0 ? ' (retry succeeded)' : ''}`
      })
      succeeded = true
      break
    }

    if (!succeeded) {
      safeRevertToHead(workingDir, headBefore)
      restoreWorkingFile(absFile, originalFileContent)
      entries.push({
        id: entryId,
        filename: suggestion.filename,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        severity,
        confidence,
        confidenceLabel,
        title,
        status: 'skipped',
        reason: lastFailureReason,
        gateNote: lastErrorDetail
          ? lastErrorDetail.replace(/\s+/g, ' ').slice(0, 120)
          : undefined
      })
    }
  }

  // Account for any findings reported in the PR summary that lacked an inline review comment
  if (
    typeof summaryTotalFindings === 'number' &&
    summaryTotalFindings > suggestions.length
  ) {
    const gap = summaryTotalFindings - suggestions.length
    for (let g = 0; g < gap; g++) {
      entries.push({
        id: `summary-${g + 1}`,
        filename: '',
        startLine: 0,
        endLine: 0,
        severity: 'info',
        confidence: 0,
        confidenceLabel: 'low',
        title: `Summary-only finding #${g + 1}`,
        status: 'skipped',
        reason: 'not_posted_inline',
        suggestionNote: 'Counted in PR summary without an inline comment anchor'
      })
    }
  }

  const ledger = buildLedgerSummary(entries)
  assertLedgerInvariant(ledger)
  return {ledger, committedSuggestions, commitCount}
}

export async function handleFixCommand(
  context: any,
  parsed: ParsedCommand,
  isPR: boolean,
  repoFullName: string,
  issueNumber: number,
  commenter: string,
  getOptionsFn: () => Options
): Promise<void> {
  const repo = context.repo()
  const {payload} = context
  const prContext = getPRContext(context)
  const includeAll = parsed.args.includes('--all')
  const mode: 'default' | 'all' = includeAll ? 'all' : 'default'

  console.log('FIX_PIPELINE_CONTEXT', {
    event: prContext.eventType,
    issueNumber: prContext.issueNumber,
    prNumber: prContext.prNumber,
    hasPullRequestObject: prContext.hasPullRequestObject,
    isValid: prContext.isValid,
    mode
  })

  if (!prContext.isValid || prContext.prNumber === null) {
    await context.octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body: '❌ Unable to determine pull request context for automated fixes.'
    })
    return
  }

  if (!isPR) {
    await context.octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body: '⚠️ Automated fixes are only available on Pull Requests, not Issues.'
    })
    return
  }

  trackEvent('AUTO_FIX_STARTED', {
    issueNumber: prContext.issueNumber,
    repo: repoFullName,
    commenter,
    mode
  })

  try {
    const prAuthor =
      payload.issue?.user?.login || payload.pull_request?.user?.login
    const repoOwner = payload.repository?.owner?.login

    if (commenter !== prAuthor && commenter !== repoOwner) {
      try {
        const {data: permission} =
          await context.octokit.repos.getCollaboratorPermissionLevel({
            owner: repo.owner,
            repo: repo.repo,
            username: commenter
          })
        if (!['admin', 'maintain', 'write'].includes(permission.permission)) {
          await context.octokit.issues.createComment({
            owner: repo.owner,
            repo: repo.repo,
            issue_number: issueNumber,
            body: '❌ You do not have permission to trigger automated fixes for this pull request.'
          })
          return
        }
      } catch {
        await context.octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: issueNumber,
          body: '❌ You do not have permission to trigger automated fixes for this pull request.'
        })
        return
      }
    }

    const eligibility = await verifyEligibility(
      context.payload.repository.owner.id,
      repoFullName,
      context.payload.repository.private,
      'fix'
    )

    if (!eligibility.eligible) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: `❌ **Fix Ineligible**: ${eligibility.reason}${
          eligibility.usageUsed !== undefined
            ? `\n\nUsage: ${eligibility.usageUsed}/${eligibility.usageLimit} units used.`
            : ''
        }`
      })
      return
    }

    const fixWarning = eligibility.warning

    await als.run(
      {
        probotContext: context,
        octokit: context.octokit,
        repo: context.repo()
      },
      async () => {
        setOctokit(context.octokit)

        let workingDir: string | undefined
        let askpassPath: string | undefined
        let prevGitAskpass: string | undefined

        const loadingComment = await context.octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: issueNumber,
          body: `🔄 Generating automated fixes (${mode === 'all' ? '`--all` draft mode' : 'high-confidence mode'}, one commit per finding)... This may take a moment.`
        })

        try {
          await admit(context, 'fix')

          const options = getOptionsFn()
          options.createRemedyPR = true

          const isPaidUser =
            eligibility.plan !== 'free' && eligibility.plan !== 'none'
          const fixModel = isPaidUser
            ? Options.PAID_PRIMARY_MODEL
            : options.lightModel
          const fixFallbacks = isPaidUser
            ? Options.PAID_AUTOFIX_FALLBACKS
            : undefined
          const aiOptions = new AIOptions(fixModel, null)

          const {
            suggestions: existingSuggestions,
            summaryContext,
            summaryTotalFindings
          } = await parseExistingReviewContext(
            context.octokit,
            repo.owner,
            repo.repo,
            prContext.prNumber!
          )

          const {data: prData} = await context.octokit.pulls.get({
            owner: repo.owner,
            repo: repo.repo,
            pull_number: prContext.prNumber!
          })

          const shortSHA = prData.head.sha
            ? prData.head.sha.substring(0, 7)
            : Date.now().toString(36)
          const branchName = `prix/fix/pr-${prData.number}-${shortSHA}`

          const tempDir = join(
            tmpdir(),
            `prix-fix-${repo.owner}-${repo.repo}-${prContext.prNumber}-${Date.now()}`
          )

          if (existingSuggestions.length > 0) {
            try {
              const installationId = context.payload.installation?.id
              if (!installationId) {
                throw new Error('No installation ID found in payload')
              }
              const tokenResp =
                await context.octokit.apps.createInstallationAccessToken({
                  installation_id: installationId
                })
              const token = tokenResp.data.token

              if (existsSync(tempDir)) {
                rmSync(tempDir, {recursive: true, force: true})
              }
              mkdirSync(tempDir, {recursive: true})

              askpassPath = join(tmpdir(), '.git-askpass-' + Date.now())
              const isWin = process.platform === 'win32'
              writeFileSync(
                askpassPath,
                isWin
                  ? `@echo off\r\necho ${token}\r\n`
                  : `#!/bin/sh\necho "${token}"\n`,
                isWin ? {} : {mode: 0o700}
              )
              const askpassEnv = {GIT_ASKPASS: askpassPath}

              const cloneUrl = `https://github.com/${repo.owner}/${repo.repo}.git`
              const cloneResult = prixSpawn(
                'git',
                ['clone', '--quiet', '--depth=1', '--no-checkout', cloneUrl, '.'],
                {cwd: tempDir, env: askpassEnv}
              )
              if (cloneResult.status !== 0) {
                throw new Error(`Git clone failed: ${cloneResult.stderr}`)
              }

              const headCloneUrl = `https://github.com/${prData.head.repo.full_name}.git`
              const fetchResult = prixSpawn(
                'git',
                ['fetch', '--depth=1', headCloneUrl, prData.head.sha],
                {cwd: tempDir, env: askpassEnv}
              )
              if (fetchResult.status !== 0) {
                throw new Error(`Git fetch failed: ${fetchResult.stderr}`)
              }

              const checkoutResult = prixSpawn(
                'git',
                ['checkout', prData.head.sha],
                {cwd: tempDir}
              )
              if (checkoutResult.status !== 0) {
                throw new Error(`Git checkout failed: ${checkoutResult.stderr}`)
              }

              const branchResult = prixSpawn(
                'git',
                ['checkout', '-B', branchName],
                {cwd: tempDir}
              )
              if (branchResult.status !== 0) {
                throw new Error(
                  `Git branch creation failed: ${branchResult.stderr}`
                )
              }

              prevGitAskpass = process.env.GIT_ASKPASS
              process.env.GIT_ASKPASS = askpassPath

              prixSpawn('git', ['config', 'user.name', 'github-actions[bot]'], {
                cwd: tempDir
              })
              prixSpawn(
                'git',
                [
                  'config',
                  'user.email',
                  'github-actions[bot]@users.noreply.github.com'
                ],
                {cwd: tempDir}
              )

              workingDir = tempDir
              const currentStore = als.getStore()
              if (currentStore) {
                ;(currentStore as any).workingDir = workingDir
              }
            } catch (checkoutErr: any) {
              await context.octokit.issues.updateComment({
                owner: repo.owner,
                repo: repo.repo,
                comment_id: loadingComment.data.id,
                body: `❌ Failed to checkout repository: ${checkoutErr.message}`
              })
              return
            }
          }

          let finalMessage: string
          if (
            existingSuggestions.length === 0 &&
            !(summaryTotalFindings && summaryTotalFindings > 0)
          ) {
            finalMessage =
              '✅ No fixable issues found in existing review comments'
          } else {
            const heavyBot = new Bot(options, aiOptions, fixFallbacks)
            const {ledger, committedSuggestions, commitCount} =
              await runChunkedAutofix({
                workingDir: workingDir || process.cwd(),
                suggestions: existingSuggestions,
                summaryContext,
                summaryTotalFindings,
                mode,
                llmClient: heavyBot,
                baseCheckout: new ApiCheckout(context, {
                  owner: prData.head.repo.owner.login,
                  repo: prData.head.repo.name,
                  ref: prData.head.sha,
                  branch: prData.head.ref
                })
              })

            const ledgerMd = renderLedgerMarkdown(ledger, mode)

            if (commitCount === 0) {
              finalMessage = `ℹ️ **No automated commits created**\n\nAll findings were accounted for below without modifying code (none passed eligibility + safety gates).\n\n${ledgerMd}`
            } else {
              const prResult = await createRemedyPR({
                suggestions: committedSuggestions,
                options,
                forceDraft: includeAll || ledger.partial > 0,
                preCommitted: true,
                branchName,
                ledger,
                mode,
                suppressFeedbackComment: true,
                prData: {
                  number: prData.number,
                  baseBranch: prData.base.ref,
                  headSHA: prData.head.sha,
                  owner: repo.owner,
                  repo: repo.repo
                }
              })

              if (prResult?.success && prResult.prUrl) {
                finalMessage = `✅ **Automated fixes generated and ${includeAll ? 'Draft PR' : 'PR'} created!**\n\n- **PR:** #${prResult.prNumber}\n- **Branch:** \`${prResult.branchName}\`\n- **Commits:** ${commitCount} atomic commit${commitCount === 1 ? '' : 's'} (one per finding)\n- **URL:** ${prResult.prUrl}\n\n${ledgerMd}\n\nRun \`!prix verify\` on the helper PR to compare it with its base (Pro or higher, one operation).`
              } else {
                finalMessage = `❌ **Failed to create remedy PR**\n\n${prResult?.error || 'Unknown error during PR creation'}\n\n${ledgerMd}`
              }
            }
          }

          await context.octokit.issues.updateComment({
            owner: repo.owner,
            repo: repo.repo,
            comment_id: loadingComment.data.id,
            body: finalMessage
          })

          if (fixWarning) {
            await context.octokit.issues.createComment({
              owner: repo.owner,
              repo: repo.repo,
              issue_number: issueNumber,
              body: fixWarning
            })
          }

          trackEvent('AUTO_FIX_COMPLETED', {
            repo: repoFullName,
            tier: eligibility.plan,
            quota: eligibility.usageUsed,
            mode
          })
        } catch (fixErr: any) {
          await context.octokit.issues.updateComment({
            owner: repo.owner,
            repo: repo.repo,
            comment_id: loadingComment.data.id,
            body: `❌ Failed to generate automated fixes: ${
              fixErr instanceof AllModelsFailedError
                ? 'Our AI servers are currently experiencing high demand. Please try again in a few minutes. If the issue persists, contact support.'
                : fixErr.message
            }`
          })
          throw fixErr
        } finally {
          if (askpassPath) {
            try {
              if (process.env.GIT_ASKPASS === askpassPath) {
                process.env.GIT_ASKPASS = prevGitAskpass
              }
              rmSync(askpassPath, {force: true})
            } catch (cleanupErr: any) {
              console.warn(
                `[ISSUE COMMAND] Failed to cleanup askpass: ${cleanupErr.message}`
              )
            }
          }
          if (workingDir) {
            try {
              rmSync(workingDir, {recursive: true, force: true})
            } catch (cleanupErr: any) {
              console.warn(
                `[ISSUE COMMAND] Failed to cleanup temp directory: ${cleanupErr.message}`
              )
            }
          }
        }
      }
    )
  } catch (err: any) {
    Sentry?.captureException?.(err, {
      extra: {issueNumber, repo: repoFullName}
    })
    trackError(err, {issueNumber, repo: repoFullName, flow: 'auto_fix'})
    console.error('[ISSUE COMMAND] Fix generation failed', {
      issueNumber,
      repo: repoFullName,
      error: err.message,
      stack: err.stack
    })
  }
}
