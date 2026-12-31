import {rmSync} from 'fs'
import {join} from 'path'
import {tmpdir} from 'os'
import {Options, AIOptions} from '../options'
import {als} from '../context'
import {setOctokit} from '../octokit'
import {Sentry} from '../monitoring/sentry'
import {trackEvent, trackError} from '../analytics/events'
import {verifyEligibility, admit} from '../eligibility'
import {parseExistingReviewContext} from '../review/comment-parser'
import {createRemedyPR} from '../review'
import {ApiCheckout} from '../api-checkout'
import {Bot, AllModelsFailedError} from '../bot'
import {prixSpawn} from '../utils'
import {
  parseReviewToIssue,
  extractChangedContent,
  processGroupedIssues
} from '../autofix'
import {type ParsedCommand} from '../command-parser'
import {getPRContext} from './state'

export async function handleFixCommand(
  context: any,
  _parsed: ParsedCommand,
  isPR: boolean,
  repoFullName: string,
  issueNumber: number,
  commenter: string,
  getOptionsFn: () => Options
): Promise<void> {
  const repo = context.repo()
  const {payload} = context
  const prContext = getPRContext(context)

  console.log('FIX_PIPELINE_CONTEXT', {
    event: prContext.eventType,
    issueNumber: prContext.issueNumber,
    prNumber: prContext.prNumber,
    hasPullRequestObject: prContext.hasPullRequestObject,
    isValid: prContext.isValid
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
    commenter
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
          body: '🔄 Generating automated fixes... This may take a moment.'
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

          const {suggestions: existingSuggestions, summaryContext} =
            await parseExistingReviewContext(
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

              const {mkdirSync, existsSync, writeFileSync} = await import('fs')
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
                [
                  'clone',
                  '--quiet',
                  '--depth=1',
                  '--no-checkout',
                  cloneUrl,
                  '.'
                ],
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
                throw new Error(
                  `Git checkout failed: ${checkoutResult.stderr}`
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

          let prResult:
            | {
                success: boolean
                prNumber?: number
                prUrl?: string
                branchName?: string
                error?: string
              }
            | undefined
          let successfullyFixedCount = 0
          let skippedCount = 0

          if (existingSuggestions.length > 0) {
            if (!workingDir) {
              throw new Error(
                'Working directory not initialized - repository checkout failed'
              )
            }

            const heavyBot = new Bot(options, aiOptions, fixFallbacks)
            const enhancedSuggestions = []
            const issuesToProcess = []
            const suggestionsWithRemedies = []

            const suggestionsByFile = new Map<string, typeof existingSuggestions>()
            for (const s of existingSuggestions) {
              const list = suggestionsByFile.get(s.filename) || []
              list.push(s)
              suggestionsByFile.set(s.filename, list)
            }

            for (const suggestion of existingSuggestions) {
              if (suggestion.remedy && suggestion.remedy.length > 10) {
                suggestionsWithRemedies.push(suggestion)
                continue
              }

              const issue = parseReviewToIssue(
                suggestion.description?.split(':')[0] || 'Fix needed',
                suggestion.description || 'Fix this issue',
                suggestion.severity || 'minor',
                suggestion.filename,
                suggestion.startLine,
                suggestion.endLine
              )

              const siblingHints = (suggestionsByFile.get(suggestion.filename) || [])
                .filter(s => s !== suggestion)
                .slice(0, 6)
                .map(s => {
                  const summaryLine = (s.description || '').split('\n')[0].trim().slice(0, 140)
                  return `[${s.severity || 'minor'} L${s.startLine}] ${summaryLine}`
                })
              if (siblingHints.length > 0) issue.relatedHints = siblingHints
              if (suggestion.remedy && suggestion.remedy.trim()) {
                issue.remedyHint = suggestion.remedy.trim()
              }
              if (summaryContext) issue.summaryContext = summaryContext

              const autofixableCategories = [
                'performance',
                'security',
                'reliability',
                'syntax',
                'logic',
                'api'
              ]
              const isAutofixable =
                autofixableCategories.includes(issue.category) ||
                issue.severity === 'critical' ||
                issue.severity === 'major'
              if (!isAutofixable) {
                suggestionsWithRemedies.push(suggestion)
                continue
              }

              issuesToProcess.push({
                issue,
                location: {
                  filename: suggestion.filename,
                  startLine: suggestion.startLine,
                  endLine: suggestion.endLine
                },
                originalSuggestion: suggestion
              })
            }

            let autofixResults = []
            try {
              autofixResults = await processGroupedIssues(
                issuesToProcess.map(i => ({
                  issue: i.issue,
                  location: i.location
                })),
                {
                  apiCheckout: new ApiCheckout(context, {
                    owner: prData.head.repo.owner.login,
                    repo: prData.head.repo.name,
                    ref: prData.head.sha,
                    branch: prData.head.ref
                  }),
                  enabledCategories: [
                    'performance',
                    'security',
                    'reliability',
                    'syntax',
                    'logic',
                    'api'
                  ],
                  maxSeverity: 'major',
                  dryRun: true
                },
                heavyBot
              )
            } catch (e) {
              console.warn(
                '[AUTOFIX] Direct patching failed (likely a fork permission issue):',
                e
              )
              autofixResults = issuesToProcess.map(() => ({
                success: false,
                error: 'Direct patching failed (fork permission)'
              }))
            }

            for (let i = 0; i < issuesToProcess.length; i++) {
              const {originalSuggestion} = issuesToProcess[i]
              const result = autofixResults[i]
              if (
                result.success &&
                'patchResult' in result &&
                result.patchResult?.patchedCode
              ) {
                const patch = result.patchResult
                if (!patch.originalCode || !patch.patchedCode) {
                  enhancedSuggestions.push(originalSuggestion)
                  continue
                }
                const originalLines = patch.originalCode.split('\n')
                const newLines = patch.patchedCode.split('\n')
                const llmResponse =
                  'llmResponse' in result ? result.llmResponse : undefined
                const changedContent = extractChangedContent(
                  originalLines,
                  newLines,
                  originalSuggestion.startLine,
                  originalSuggestion.endLine,
                  llmResponse
                )
                if (changedContent) {
                  enhancedSuggestions.push({
                    ...originalSuggestion,
                    startLine:
                      patch.appliedStartLine || originalSuggestion.startLine,
                    endLine: patch.appliedEndLine || originalSuggestion.endLine,
                    remedy: changedContent,
                    fullPatchedContent: patch.patchedCode,
                    astValid: patch.astValid ?? true,
                    validationConfidence:
                      patch.validationConfidence ?? ('partial' as const)
                  })
                } else {
                  enhancedSuggestions.push(originalSuggestion)
                }
              } else {
                enhancedSuggestions.push(originalSuggestion)
              }
            }

            enhancedSuggestions.push(...suggestionsWithRemedies)
            successfullyFixedCount = enhancedSuggestions.filter(
              s => (s.remedy && s.remedy.length > 0) || s.fullPatchedContent
            ).length
            skippedCount = existingSuggestions.length - successfullyFixedCount

            prResult = await createRemedyPR({
              suggestions: enhancedSuggestions,
              options,
              suppressFeedbackComment: true,
              prData: {
                number: prData.number,
                baseBranch: prData.base.ref,
                headSHA: prData.head.sha,
                owner: repo.owner,
                repo: repo.repo
              }
            })
          }

          let finalMessage: string
          if (existingSuggestions.length === 0) {
            finalMessage =
              '✅ No fixable issues found in existing review comments'
          } else if (prResult?.success && prResult.prUrl) {
            const skippedReport =
              skippedCount > 0 ? ` (${skippedCount} skipped)` : ''
            finalMessage = `✅ **Automated fixes generated and PR created!**\n\n- **PR:** #${prResult.prNumber}\n- **Branch:** \`${prResult.branchName}\`\n- **URL:** ${prResult.prUrl}\n\n*${successfullyFixedCount} of ${existingSuggestions.length} issues fixed${skippedReport}*\n\nRun \`!prix verify\` on the helper PR to compare it with its base (Pro or higher, one operation).`
          } else {
            finalMessage = `❌ **Failed to create remedy PR**\n\n${prResult?.error || 'Unknown error during PR creation'}\n\nPlease check the logs for details.`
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
            quota: eligibility.usageUsed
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
