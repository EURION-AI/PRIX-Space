import {Probot, ApplicationFunctionOptions} from 'probot'
import * as express from 'express'
import {json, Request, Response, NextFunction} from 'express'

import {Options} from './src/options'
import {handleCiCommand} from './src/ci-command'
import {handleTestCommand} from './src/test-command'
import {handleVerify} from './src/verification/github'
import {invalidateVerification} from './src/verification/queue'
import {handleIntelligenceCommand} from './src/intelligence/commands'
import {publishOrUpdateWalkthrough} from './src/intelligence/walkthrough'
import {handleConnectedCommand} from './src/connected/commands'
import {handleAutonomousCommand} from './src/autonomous/commands'
import {handleBacklogCommand} from './src/backlog/commands'
import {ConfigError, readConfig} from './src/prix-config'
import {Prompts} from './src/prompts'
import {run as runAudit} from './src/review'
import {run as runChat} from './src/review-comment'
import {als, getCurrentContext} from './src/context'
import {octokit, setOctokit} from './src/octokit'
import {recordPROutcome, type VerifiedSuggestion} from './src/review'
import {triage} from './src/follow-ups'
import {rmSync} from 'fs'
import {join, basename} from 'path'
import {tmpdir} from 'os'
import {initSentry, Sentry} from './src/monitoring/sentry'
import {trackEvent, trackError} from './src/analytics/events'
import {
  verifyEligibility,
  logAuditCompletion,
  admit
} from './src/eligibility'
import {registerPrixApiRoutes} from './src/routes/api'
import {
  parseExistingReviewComments,
  parseReviewCommentBody,
  type ParsedReviewComment
} from './src/review/comment-parser'
import {
  generatePlan,
  formatPlanAsComment,
  type PlanTier
} from './src/issue-planner'
import {ApiCheckout} from './src/api-checkout'
import {Bot, AllModelsFailedError} from './src/bot'
import {AIOptions} from './src/options'
import {prixSpawn} from './src/utils'
import {createRemedyPR} from './src/review'
import {
  processIssueForAutofix,
  parseReviewToIssue,
  extractChangedContent,
  processGroupedIssues,
  type AutofixResult
} from './src/autofix'
import {
  parsePrixCommand,
  isBotComment,
  type ParsedCommand
} from './src/command-parser'
import {
  chooseTargetMode,
  claimMergeResolution,
  fetchPullRequestWithMergeable,
  finalizeMergeResolution,
  formatResolutionSummary,
  runMergeResolution
} from './src/merge-resolver'

import {enqueueTask, getQueueLength} from './src/queue'

import {
  getPrLimit,
  getAiLimit,
  getAiLimitHits,
  incrementAiLimitHit
} from './src/concurrency'

// Import COMMENT_TAG to identify bot comments correctly
const COMMENT_TAG = '<!-- This is an auto-generated comment by PRIX AI -->'
const debug: (...args: any[]) => void =
  process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => {}

// Process locking to prevent duplicate plan generation
const activeIssuePlans = new Map<string, Set<string>>()
const repoLocks = new Set<string>()
const completedPlans = new Set<string>() // tracks "${repoFullName}:${issueNumber}" for completed plans
const reviewedPRs = new Map<string, string>() // tracks "${repoFullName}:${prNumber}" -> head.sha for last review

/**
 * Centralized helper to extract PR context from both pull_request and issue_comment events
 */
interface PRContext {
  owner: string
  repo: string
  prNumber: number | null
  issueNumber: number | null
  isValid: boolean
  eventType: string
  hasPullRequestObject: boolean
}

function getPRContext(context: any): PRContext {
  const payload = context.payload || {}
  const repo = context.repo()
  const eventType = context.name || 'unknown'

  // Try to extract from pull_request event
  if (payload.pull_request?.number) {
    return {
      owner: repo.owner,
      repo: repo.repo,
      prNumber: payload.pull_request.number,
      issueNumber: payload.pull_request.number,
      isValid: true,
      eventType,
      hasPullRequestObject: true
    }
  }

  // Try to extract from issue_comment event (comment on PR)
  if (payload.issue?.pull_request && payload.issue.number) {
    return {
      owner: repo.owner,
      repo: repo.repo,
      prNumber: payload.issue.number,
      issueNumber: payload.issue.number,
      isValid: true,
      eventType,
      hasPullRequestObject: true
    }
  }

  // No PR context found
  return {
    owner: repo.owner,
    repo: repo.repo,
    prNumber: null,
    issueNumber: payload.issue?.number || null,
    isValid: false,
    eventType,
    hasPullRequestObject: !!payload.issue?.pull_request
  }
}

/**
 * PRIX (AI PR Reviewer and Auditor)
 * Probot Service Entry Point
 */
export default (app: Probot, {getRouter}: ApplicationFunctionOptions) => {
  // Force log level to warn for the app and its sub-loggers (silences HTTP noise)
  ;(app.log as any).level = 'warn'

  // Override landing page to stop asset requests (robot.svg, primer.css, etc.)
  if (getRouter) {
    const router = getRouter()

    router.get('/', (req, res) =>
      res.status(200).send('PRIX AI Auditor is active.')
    )
    router.get('/probot', (req, res) =>
      res.status(200).send('PRIX AI Auditor is active.')
    )
    router.get('/health', (req, res) =>
      res.status(200).json({
        status: 'ok',
        uptime: process.uptime(),
        timestamp: new Date().toISOString()
      })
    )
    router.get('/ready', (req, res) =>
      res.status(200).json({
        ready: true,
        checks: {
          queueDepth: getQueueLength(),
          aiConcurrencyHits: getAiLimitHits()
        },
        uptime: process.uptime()
      })
    )
  }

  // 0. GitHub App Configuration Validation
  console.log('[GITHUB APP CONFIG] Validating configuration...')
  console.log('[GITHUB APP CONFIG] Required webhook subscriptions:')
  console.log('  - issue_comment.created (for !prix commands on Issues/PRs)')
  console.log('  - pull_request (for PR reviews)')
  console.log('  - pull_request_review_comment (for PR review comments)')
  console.log('  - issues (for issue events)')
  console.log('[GITHUB APP CONFIG] Required repository permissions:')
  console.log('  - Issues: Read & Write')
  console.log('  - Pull Requests: Read & Write')
  console.log('  - Contents: Read & Write for draft PRs')
  console.log('  - Actions: Read for CI diagnosis')
  console.log('  - Metadata: Read')
  console.log('[GITHUB APP CONFIG] Configuration validation complete')
  console.log('')

  // Log incoming webhooks (debug level only)
  app.onAny(async (context: any) => {
    const payload = context.payload as any
    debug('[WEBHOOK RECEIVED]', {
      event: context.name,
      action: payload?.action,
      repo: payload?.repository?.full_name,
      timestamp: new Date().toISOString()
    })
  })

  // 1. Custom HTTP Routes (Mount API)
  if (getRouter) {
    registerPrixApiRoutes(getRouter('/api'), app.log)
  }

  // Initialize error monitoring
  initSentry()

  app.log.info('PRIX Service Started')
  trackEvent('SERVICE_STARTED', {version: process.env.npm_package_version})

  // SECURITY: Webhook secret verification is handled automatically by Probot
  // Probot rejects requests with invalid/missing signatures when WEBHOOK_SECRET is set
  if (!process.env.WEBHOOK_SECRET) {
    app.log.error(
      'SECURITY WARNING: WEBHOOK_SECRET not set. Webhook verification is DISABLED.'
    )
    app.log.error(
      'Set WEBHOOK_SECRET environment variable to secure your webhooks.'
    )
    // Continue anyway for development, but log stern warning
  }

  // Sanitize Private Key (handles mangled newlines from environment variables)
  if (process.env.PRIVATE_KEY) {
    process.env.PRIVATE_KEY = process.env.PRIVATE_KEY.replace(/\\n/g, '\n') // Fix literal \n
      .replace(/^"(.*)"$/, '$1') // Remove surrounding quotes
  }

  // Helper to initialize options from environment variables (100% plug-and-play)
  const getOptions = () => {
    const primaryModel = Options.getEnvModel()
    const lightModel = Options.getEnvLightModel()
    return new Options(
      process.env.LOG_LEVEL === 'debug', // DEBUG from env
      false, // DISABLE_REVIEW
      false, // DISABLE_RELEASE_NOTES
      '0', // MAX_FILES
      false, // REVIEW_SIMPLE_CHANGES
      false, // REVIEW_COMMENT_LGTM
      null, // PATH_FILTERS
      '', // SYSTEM_MESSAGE
      lightModel, // OPENROUTER_LIGHT_MODEL (defaults to OPENROUTER_MODEL)
      primaryModel, // OPENROUTER_MODEL
      process.env.MODEL_TEMPERATURE || '0.0',
      process.env.RETRIES || '3',
      process.env.TIMEOUT_MS || '120000',
      process.env.CONCURRENCY_LIMIT || '6',
      process.env.GITHUB_CONCURRENCY_LIMIT || '6',
      process.env.API_BASE_URL || 'https://openrouter.ai/api/v1',
      process.env.LANGUAGE || 'en-US',
      process.env.CREATE_REMEDY_PR === 'true',
      process.env.ENABLE_AUTO_PR === 'true',
      process.env.STRICT_MODE === 'true'
    )
  }

  // 1. Event Listeners for PR Audit
  app.on(['pull_request.synchronize','pull_request.edited','pull_request.closed'],async ctx=>{
    const number = ctx.payload.pull_request.number
    // Delayed webhook deliveries can describe a superseded revision.
    await invalidateVerification(ctx.payload.repository.id, number, async () =>
      (await ctx.octokit.pulls.get({...ctx.repo(),pull_number:number})).data
    ).catch(()=>app.log.warn('Could not invalidate verification'))
  })
  app.on(
    [
      'pull_request.opened',
      'pull_request.ready_for_review',
      'pull_request.synchronize',
      'pull_request.reopened'
    ],
    async context => {
      const {queued, error: queueError} = await enqueueTask(async () => {
        // Use separate outer PR limiter so inner LLM calls can never deadlock
        const prLimit = getPrLimit()
        return prLimit(async () => {
          const {payload} = context
          const prNumber = payload.pull_request.number
          const repo = context.repo()

          app.log.info(
            `Received ${context.name}.${payload.action} for PR #${prNumber}`
          )

          trackEvent('PR_REVIEW_STARTED', {
            prNumber,
            repo: `${repo.owner}/${repo.repo}`,
            action: payload.action
          })

          // --- ELIGIBILITY GATE ---
          let userPlan = 'free'
          let usageWarning: string | undefined
          let skipReason: string | undefined
          const githubId = payload.repository.owner.id
          const repoFullName = payload.repository.full_name
          try {
            const isPrivate = payload.repository.private

            const eligibility = await verifyEligibility(
              githubId,
              repoFullName,
              isPrivate,
              'review'
            )
            userPlan = eligibility.plan
            usageWarning = eligibility.warning

            if (!eligibility.eligible) {
              skipReason = eligibility.reason
              trackEvent('AUDIT_SKIPPED', {
                repo: repoFullName,
                reason: eligibility.reason,
                plan: eligibility.plan,
                prsUsed: eligibility.prsUsed
              })
            }
          } catch (eligibilityErr: any) {
            app.log.error(
              `Error during eligibility check: ${eligibilityErr.message}`
            )
            return
          }
          // --- END ELIGIBILITY GATE ---

          // Silently skip if not eligible (already logged above)
          if (skipReason) return

          // Skip review on reopen if no new commits since last review
          if (payload.action === 'reopened') {
            const reviewKey = `${repo.owner}/${repo.repo}:${prNumber}`
            const lastReviewedSha = reviewedPRs.get(reviewKey)
            const currentSha = payload.pull_request.head.sha

            if (lastReviewedSha && lastReviewedSha === currentSha) {
              app.log.info(
                `Skipping review for reopened PR #${prNumber} — no new commits since last review`
              )
              trackEvent('PR_REVIEW_SKIPPED_REOPEN', {
                prNumber,
                repo: `${repo.owner}/${repo.repo}`
              })
              return
            }
          }

          try {
            const options = getOptions()
            const prompts = new Prompts()

            const tempDir = join(
              tmpdir(),
              `prix_audit_${payload.pull_request.id}_${Date.now()}`
            )

            await als.run(
              {
                probotContext: context,
                octokit: context.octokit,
                repo: context.repo(),
                workingDir: tempDir
              },
              async () => {
                try {
                  // Automatic reviews are read-only. Repairs require an explicit command.
                  options.createRemedyPR = false
                  options.enableAutoPR = false
                  setOctokit(context.octokit)
                  const auditResult=await runAudit(context,options,prompts,userPlan)

                  // Track reviewed SHA to skip redundant reviews on reopen
                  const prReviewKey = `${repo.owner}/${repo.repo}:${prNumber}`
                  if (!auditResult.skipped) reviewedPRs.set(prReviewKey, payload.pull_request.head.sha)

                  if (!auditResult.skipped) {
                    trackEvent('PR_REVIEW_COMPLETED', {
                      prNumber,
                      repo: `${repo.owner}/${repo.repo}`
                    })

                    try {
                      const githubId = payload.repository.owner.id
                      const repoFullName = payload.repository.full_name
                      await logAuditCompletion(
                        githubId,
                        repoFullName,
                        prNumber,
                        auditResult.metrics
                      )
                      app.log.info(
                        `Successfully logged audit completion for ${repoFullName} PR #${prNumber}`
                      )
                    } catch (logErr: any) {
                      app.log.error(
                        `Failed to log audit completion: ${logErr.message}`
                      )
                    }

                    // Publish or update the single tracked PR walkthrough comment for substantial PRs
                    try {
                      const prFilesRes = await context.octokit.pulls.listFiles({
                        owner: repo.owner,
                        repo: repo.repo,
                        pull_number: prNumber,
                        per_page: 50
                      })
                      const wtFiles = (prFilesRes.data || []).map((f: any) => ({
                        filename: f.filename,
                        status: f.status,
                        additions: Number(f.additions || 0),
                        deletions: Number(f.deletions || 0)
                      }))
                      await publishOrUpdateWalkthrough({
                        api: context.octokit,
                        owner: repo.owner,
                        repo: repo.repo,
                        repoFullName,
                        githubId,
                        installationId: Number(payload.installation?.id || 0),
                        repositoryId: Number(payload.repository.id),
                        prNumber,
                        commitSha: payload.pull_request.head.sha,
                        prTitle: payload.pull_request.title,
                        files: wtFiles
                      })
                    } catch (wtErr: any) {
                      app.log.warn(`Walkthrough skipped: ${wtErr?.message || 'error'}`)
                    }
                  }

                  if (usageWarning) {
                    try {
                      await context.octokit.issues.createComment({
                        owner: repo.owner,
                        repo: repo.repo,
                        issue_number: prNumber,
                        body: usageWarning
                      })
                      app.log.info(`Posted usage warning on PR #${prNumber}`)
                    } catch (warnErr: any) {
                      app.log.error(
                        `Failed to post usage warning: ${warnErr.message}`
                      )
                    }
                  }
                } catch (auditErr: any) {
                  Sentry?.captureException?.(auditErr, {
                    extra: {prNumber, repo, tempDir}
                  })
                  trackError(auditErr, {prNumber, repo, flow: 'audit'})
                  throw auditErr
                } finally {
                  try {
                    rmSync(tempDir, {recursive: true, force: true})
                  } catch (cleanupErr: any) {
                    app.log.error(
                      `Failed to cleanup ${tempDir}: ${cleanupErr.message}`
                    )
                    console.error('Cleanup failed', {
                      tempDir,
                      error: cleanupErr.message
                    })
                  }
                }
              }
            )

            app.log.info(`Successfully processed audit for PR #${prNumber}`)
          } catch (err: any) {
            Sentry?.captureException?.(err, {extra: {prNumber, repo}})
            trackError(err, {prNumber, repo, flow: 'pr_review'})

            const errorMessage = err.message || 'Unknown error'
            app.log.error(`PR audit failed — PR #${prNumber}: ${errorMessage}`)
            console.error('PR_REVIEW_FAILED', {
              prNumber,
              repo,
              error: errorMessage
            })
          }
        })
      })
      if (!queued) {
        app.log.warn(`[QUEUE] PR event dropped: ${queueError}`)
      }
    }
  )

  // 3. Event Listeners for PR Outcome Tracking (Learning Loop)
  app.on('pull_request.closed', async context => {
    const {payload} = context
    const pr = payload.pull_request
    const repo = context.repo()

    // Only track PRs that were created by the bot (auto-remedy PRs)
    const isBotPR =
      pr.user?.login === 'github-actions[bot]' ||
      pr.user?.type === 'Bot' ||
      pr.title.includes('[AI-REMEDY]')

    if (!isBotPR) return

    try {
      await als.run(
        {
          probotContext: context,
          octokit: context.octokit,
          repo: context.repo()
        },
        async () => {
          setOctokit(context.octokit)

          if (pr.merged) {
            recordPROutcome('accepted')
            trackEvent('AUTO_PR_ACCEPTED', {
              prNumber: pr.number,
              repo: `${repo.owner}/${repo.repo}`
            })
            app.log.info(
              `📊 Learning: Bot PR #${pr.number} was merged (accepted)`
            )
          } else {
            recordPROutcome('rejected')
            trackEvent('AUTO_PR_REJECTED', {
              prNumber: pr.number,
              repo: `${repo.owner}/${repo.repo}`
            })
            app.log.info(
              `📊 Learning: Bot PR #${pr.number} was closed without merge (rejected)`
            )
          }
        }
      )
    } catch (err: any) {
      Sentry?.captureException?.(err, {extra: {prNumber: pr.number, repo}})
      trackError(err, {prNumber: pr.number, repo, flow: 'pr_outcome'})
      app.log.error(
        `Failed to record PR outcome — PR #${pr.number}: ${err.message}`
      )
    }
  })

  app.on('pull_request.edited', async context => {
    const {payload} = context
    const pr = payload.pull_request
    const repo = context.repo()

    // Only track PRs that were created by the bot
    const isBotPR =
      pr.user?.login === 'github-actions[bot]' ||
      pr.user?.type === 'Bot' ||
      pr.title.includes('[AI-REMEDY]')

    if (!isBotPR) return

    try {
      await als.run(
        {
          probotContext: context,
          octokit: context.octokit,
          repo: context.repo()
        },
        async () => {
          setOctokit(context.octokit)
          recordPROutcome('modified')
          trackEvent('AUTO_PR_MODIFIED', {
            prNumber: pr.number,
            repo: `${repo.owner}/${repo.repo}`
          })
          app.log.info(
            `📊 Learning: Bot PR #${pr.number} was edited by user (modified)`
          )
        }
      )
    } catch (err: any) {
      Sentry?.captureException?.(err, {extra: {prNumber: pr.number, repo}})
      trackError(err, {prNumber: pr.number, repo, flow: 'pr_modified'})
      app.log.error(
        `Failed to record PR modification — PR #${pr.number}: ${err.message}`
      )
    }
  })

  // 4. Event Listener for "Chat with Bot" (Reply to comments) and Fix commands
  app.on('pull_request_review_comment.created', async context => {
    const {queued, error: queueError} = await enqueueTask(async () => {
      const {payload} = context
      const commentId = payload.comment.id
      const prNumber = payload.pull_request?.number
      const repo = context.repo()
      const commentBody = payload.comment.body || ''
      const commenter = payload.comment.user?.login
      const repoFullName = `${repo.owner}/${repo.repo}`

      // DEBUG: Log all review comment events
      console.log('[PR REVIEW COMMENT RECEIVED]', {
        repo: repoFullName,
        prNumber,
        commentId,
        commenter,
        timestamp: new Date().toISOString()
      })

      // SAFETY: Ignore bot comments
      if (isBotComment(commenter)) {
        console.log('[PR REVIEW COMMAND] Ignoring bot comment', {commenter})
        return
      }

      // Parse command
      const parsed = parsePrixCommand(commentBody)
      console.log('[PR REVIEW COMMAND] Parsed command', {
        isPrixCommand: parsed.isPrixCommand,
        command: parsed.command
      })

      if (parsed.command === 'triage') {
        await triage(context,parsed.args).catch(()=>app.log.warn('Could not record follow-up'))
        return
      }
      // Handle !prix fix command
      if (parsed.isPrixCommand && parsed.command === 'fix') {
        console.log('[PR REVIEW COMMAND] Processing fix command')

        // Post acknowledgment
        await context.octokit.rest.pulls.createReplyForReviewComment({
          owner: repo.owner,
          repo: repo.repo,
          pull_number: prNumber,
          comment_id: commentId,
          body: 'Please post `!prix fix` in the main pull request conversation to request fixes.'
        })

        // TODO: Implement actual fix generation for review comments

        return
      }

      // Original chat reply logic for non-command comments
      app.log.info(
        `Received ${context.name}.${payload.action} for comment ${commentId}`
      )

      trackEvent('CHAT_REPLY_STARTED', {
        commentId,
        prNumber,
        repo: repoFullName
      })

      try {
        const options = getOptions()
        const prompts = new Prompts()

        // Create a safe, isolated execution context for this event
        await als.run(
          {
            probotContext: context,
            octokit: context.octokit,
            repo: context.repo()
          },
          async () => {
            // Initialize shims for legacy compatibility
            setOctokit(context.octokit)

            // Trigger the "Chat with Bot" logic
            await runChat(context, options, prompts)

            trackEvent('CHAT_REPLY_COMPLETED', {
              commentId,
              prNumber,
              repo: repoFullName
            })
          }
        )

        app.log.info(
          `Successfully processed chat reply for comment ${commentId}`
        )
      } catch (err: any) {
        Sentry?.captureException?.(err, {extra: {commentId, prNumber, repo}})
        trackError(err, {commentId, prNumber, repo, flow: 'chat_reply'})
        app.log.error(
          `Chat reply failed — comment ${commentId}: ${err.message}`
        )
        console.error('CHAT_REPLY_FAILED', {
          commentId,
          prNumber,
          repo,
          error: err.message
        })
      }
    })
    if (!queued) {
      app.log.warn(`[QUEUE] Review comment event dropped: ${queueError}`)
    }
  })

  // 5. Unified Issue Comment Command Handler
  app.on('issue_comment', async context => {
    const {queued, error: queueError} = await enqueueTask(async () => {
      const {payload} = context
      const commentBody = payload.comment.body || ''
      const repo = context.repo()
      const issueNumber = payload.issue?.number
      const commenter = payload.comment.user?.login
      const repoFullName = `${repo.owner}/${repo.repo}`
      const action = payload.action

      // DEBUG LOGGING: Log all issue comment events
      console.log('[ISSUE COMMENT EVENT RECEIVED]', {
        action,
        repo: repoFullName,
        issueNumber,
        commenter,
        isPR: !!payload.issue?.pull_request,
        timestamp: new Date().toISOString()
      })

      // Only process created comments
      if (action !== 'created') {
        console.log('[ISSUE COMMENT] Ignoring non-created action', {action})
        return
      }

      // SAFETY: Ignore bot comments to prevent loops
      if (isBotComment(commenter)) {
        console.log('[ISSUE COMMAND] Ignoring bot comment', {commenter})
        return
      }

      // PR vs ISSUE detection
      const isPR = !!payload.issue?.pull_request
      console.log('[ISSUE COMMAND] PR vs Issue detection', {
        repo: repoFullName,
        issueNumber,
        isPR,
        type: isPR ? 'Pull Request' : 'Issue'
      })

      // Parse command
      const parsed = parsePrixCommand(commentBody)
      console.log('[ISSUE COMMAND] Parsed command', {
        isPrixCommand: parsed.isPrixCommand,
        command: parsed.command
      })

      if (!parsed.isPrixCommand) {
        return
      }

      // Handle different commands
      switch (parsed.command) {
        case 'plan':
          await handlePlanCommand(
            context,
            parsed,
            isPR,
            repoFullName,
            issueNumber,
            commenter,
            getOptions
          )
          break
        case 'fix':
          await handleFixCommand(
            context,
            parsed,
            isPR,
            repoFullName,
            issueNumber,
            commenter,
            getOptions
          )
          break
        case 'review':
          await handleReviewCommand(
            context,
            parsed,
            isPR,
            repoFullName,
            issueNumber,
            commenter,
            getOptions
          )
          break
        case 'readiness':
          if (parsed.args.includes('--release')) {
            await handleConnectedCommand(context, parsed).catch(()=>app.log.warn('Release readiness failed'))
            break
          }
          await handleVerify(context,parsed.args,true).catch(()=>app.log.warn('Verification could not be published'))
          break
        case 'verify':
          await handleVerify(context,parsed.args,false).catch(()=>app.log.warn('Verification could not be published'))
          break
        case 'impact':
        case 'contracts':
          await handleConnectedCommand(context, parsed).catch(()=>app.log.warn('Connected command failed'))
          break
        case 'heal':
        case 'implement':
        case 'completeness':
          await handleAutonomousCommand(context, parsed).catch(()=>app.log.warn('Autonomous command failed'))
          break
        case 'refactor':
        case 'optimize':
        case 'split':
        case 'rebase':
        case 'migrate':
        case 'issue':
        case 'release':
        case 'explain':
        case 'benchmark':
        case 'coverage':
        case 'reproduce':
        case 'clean':
        case 'onboarding':
        case 'checklist':
          await handleBacklogCommand(context, parsed).catch(()=>app.log.warn('Backlog command failed'))
          break
        case 'audit':
        case 'remember':
        case 'ask':
        case 'docs':
          await handleIntelligenceCommand(context, parsed).catch(()=>app.log.warn('Intelligence command could not complete'))
          break
        case 'test':
        case 'config':
        case 'ci':
          try {
            if (parsed.command === 'ci') await handleCiCommand(context, parsed.args,getOptions)
            else await handleTestCommand(context, parsed, getOptions)
          } catch (e) {
            app.log.warn('Could not complete repository command')
            await context.octokit.issues.createComment({...repo,issue_number:issueNumber,
              body:e instanceof ConfigError ? e.message : 'PRIX could not complete this request. Check repository access and retry.'}).catch(()=>{})
          }
          break
        case 'merge':
          await handleMergeCommand(
            context,
            parsed,
            isPR,
            repoFullName,
            issueNumber,
            commenter,
            getOptions
          )
          break
        case 'help':
          await handleHelpCommand(context, isPR, repoFullName, issueNumber)
          break
        default:
          console.log('[ISSUE COMMAND] Unknown command', {
            command: parsed.command
          })
      }
    })
    if (!queued) {
      app.log.warn(`[QUEUE] Issue comment event dropped: ${queueError}`)
    }
  })

  /**
   * Handle !prix plan command
   * FIXED: Webhook responds immediately, plan generation runs async
   */
  async function handlePlanCommand(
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

    console.log('[ISSUE COMMAND] Processing plan command', {
      repo: repoFullName,
      issueNumber,
      isPR
    })

    // For now, only allow plan on issues (not PRs)
    if (isPR) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '⚠️ Issue planning is currently only available on GitHub Issues, not Pull Requests.'
      })
      return
    }

    // Only repo owner can trigger plan generation
    const repoOwner = payload.repository.owner.login
    if (commenter !== repoOwner) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: `> [!WARNING]
> Only the repository owner can generate implementation plans.
>
> [Get your own Prix AI →](https://prixai.xyz)`
      })
      return
    }

    // Check if plan was already generated for this issue
    const planKey = `${repoFullName}:${issueNumber}`
    if (completedPlans.has(planKey)) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: `> [!NOTE]
> A plan has already been generated for this issue. Duplicate planning is not allowed.
>
> [Get Prix AI →](https://prixai.xyz)`
      })
      return
    }

    // Consolidated Eligibility Check (Consumption + Repo Selection + Private Repo)
    const eligibility = await verifyEligibility(
      context.payload.repository.owner.id,
      repoFullName,
      context.payload.repository.private,
      'plan'
    )

    if (!eligibility.eligible) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: `❌ **Planning Ineligible**: ${eligibility.reason}${
          eligibility.usageUsed !== undefined
            ? `\n\nUsage: ${eligibility.usageUsed}/${eligibility.usageLimit} units used.`
            : ''
        }`
      })
      console.log('[ISSUE COMMAND] Planning ineligible', {
        repo: repoFullName,
        reason: eligibility.reason
      })
      return
    }

    const usgWarning = eligibility.warning

    const lockKey = `${repoFullName}:${issueNumber}`
    repoLocks.add(lockKey)

    trackEvent('ISSUE_PLAN_STARTED', {
      issueNumber,
      repo: repoFullName,
      command: parsed.rawCommand
    })

    // Create placeholder comment immediately
    let placeholderCommentId: number | null = null
    try {
      const placeholderComment = await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '🧠 Prix is generating an implementation plan... This may take a moment.'
      })
      placeholderCommentId = placeholderComment.data.id
      console.log('[ISSUE COMMAND] Placeholder comment created', {
        commentId: placeholderCommentId
      })
    } catch (err: any) {
      console.error('[ISSUE COMMAND] Failed to create placeholder comment', {
        repo: repoFullName,
        issueNumber,
        error: err.message
      })
      repoLocks.delete(lockKey)
      return
    }

    // CRITICAL: Respond to webhook immediately, run plan generation async
    setTimeout(async () => {
      try {
        await processPlanGeneration(
          context,
          repo,
          repoFullName,
          issueNumber,
          payload,
          placeholderCommentId,
          getOptionsFn,
          eligibility.plan
        )
        if (usgWarning) {
          await context.octokit.issues.createComment({
            owner: repo.owner,
            repo: repo.repo,
            issue_number: issueNumber,
            body: usgWarning
          })
        }
      } catch (err: any) {
        console.error('[ISSUE COMMAND] Async plan generation failed', {
          repo: repoFullName,
          issueNumber,
          error: err.message,
          stack: err.stack
        })
        Sentry?.captureException?.(err, {
          extra: {issueNumber, repo: repoFullName}
        })
        trackError(err, {
          issueNumber,
          repo: repoFullName,
          flow: 'issue_plan_async'
        })
      } finally {
        // Release lock
        repoLocks.delete(lockKey)
      }
    }, 0)

    // Webhook responds immediately
    console.log(
      '[ISSUE COMMAND] Webhook acknowledged, plan generation running async'
    )
  }

  /**
   * Process plan generation asynchronously
   */
  async function processPlanGeneration(
    context: any,
    repo: any,
    repoFullName: string,
    issueNumber: number,
    payload: any,
    placeholderCommentId: number | null,
    getOptionsFn: () => Options,
    plan?: string
  ): Promise<void> {
  let tier:PlanTier = (plan as PlanTier)||'free'

    console.log('[ISSUE PLAN] Starting async plan generation', {
      repo: repoFullName,
      issueNumber
    })

    try {
      await als.run(
        {
          probotContext: context,
          octokit: context.octokit,
          repo: context.repo()
        },
        async () => {
          setOctokit(context.octokit)

          // Initialize bot for LLM calls
          const options = getOptionsFn()
          const isPaidUser = plan !== 'free' && plan !== 'none'
          const planModel = isPaidUser
            ? Options.PAID_PRIMARY_MODEL
            : options.lightModel
          const planFallbacks = isPaidUser
            ? Options.PAID_PLAN_FALLBACKS
            : undefined
          const aiOptions = new AIOptions(planModel, null)
          const bot = new Bot(options, aiOptions, planFallbacks)

          // Generate plan
          tier=await admit(context,'plan') as PlanTier
          const {plan: generatedPlan, metrics} = await generatePlan(
            {
              tier,
              owner: repo.owner,
              repo: repo.repo,
              ref: context.payload.repository.default_branch,
              issueNumber,
              issueTitle: payload.issue.title,
              issueBody: payload.issue.body || ''
            },
            bot
          )


          // Format plan as comment
          let planComment = formatPlanAsComment(generatedPlan)

          // Comment length protection
          if (planComment.length > 60000) {
            console.warn('[ISSUE PLAN] Plan too long, truncating', {
              originalLength: planComment.length
            })
            planComment =
              planComment.substring(0, 59000) + '\n\n... (truncated for length)'
          }

          // Update placeholder comment with final plan
          if (placeholderCommentId) {
            try {
              // Verify comment exists before editing
              try {
                await context.octokit.issues.getComment({
                  owner: repo.owner,
                  repo: repo.repo,
                  comment_id: placeholderCommentId
                })
              } catch {
                console.warn(
                  '[ISSUE PLAN] Placeholder comment not found, creating new comment'
                )
                throw new Error('Placeholder comment not found')
              }

              await context.octokit.issues.updateComment({
                owner: repo.owner,
                repo: repo.repo,
                comment_id: placeholderCommentId,
                body: planComment
              })

              console.log(
                '[ISSUE PLAN] Placeholder comment updated with final plan',
                {
                  commentId: placeholderCommentId,
                  planLength: planComment.length
                }
              )

              trackEvent('ISSUE_PLAN_DELIVERED', {
                issueNumber,
                repo: repoFullName,
                tier,
                commentId: placeholderCommentId,
                planLength: planComment.length
              })

              // Final delivery logging
              console.log('PLAN_COMMENT_DELIVERED', {
                repo: repoFullName,
                issueNumber,
                commentId: placeholderCommentId
              })
            } catch (editErr: any) {
              console.error(
                '[ISSUE PLAN] Failed to update placeholder comment',
                {
                  commentId: placeholderCommentId,
                  error: editErr.message
                }
              )

              // Fallback: Create new comment
              try {
                const newComment = await context.octokit.issues.createComment({
                  owner: repo.owner,
                  repo: repo.repo,
                  issue_number: issueNumber,
                  body: planComment
                })

                console.log('[ISSUE PLAN] Fallback: Created new comment', {
                  commentId: newComment.data.id
                })

                trackEvent('ISSUE_PLAN_DELIVERED_FALLBACK', {
                  issueNumber,
                  repo: repoFullName,
                  commentId: newComment.data.id
                })

                console.log('PLAN_COMMENT_DELIVERED', {
                  repo: repoFullName,
                  issueNumber,
                  commentId: newComment.data.id,
                  fallback: true
                })
              } catch (fallbackErr: any) {
                console.error(
                  '[ISSUE PLAN] Fallback comment creation also failed',
                  {
                    error: fallbackErr.message
                  }
                )
                throw fallbackErr
              }
            }
          }

          // Mark plan as completed to prevent duplicate planning
          completedPlans.add(`${repoFullName}:${issueNumber}`)

          // Log metrics
          console.log('[ISSUE PLAN] Plan generated successfully', {
            issueNumber,
            repo: repoFullName,
            filesRetrieved: metrics.filesRetrieved,
            tokenEstimate: metrics.tokenEstimate,
            executionDuration: metrics.executionDuration
          })

          trackEvent('ISSUE_PLAN_COMPLETED', {
            issueNumber,
            repo: repoFullName,
            tier,
            filesRetrieved: metrics.filesRetrieved,
            tokenEstimate: metrics.tokenEstimate,
            executionDuration: metrics.executionDuration
          })
        }
      )
    } catch (err: any) {
      // Update placeholder with error
      if (placeholderCommentId) {
        try {
          await context.octokit.issues.updateComment({
            owner: repo.owner,
            repo: repo.repo,
            comment_id: placeholderCommentId,
            body: `❌ Failed to generate implementation plan: ${
              err instanceof AllModelsFailedError
                ? 'Our AI servers are currently experiencing high demand. Please try again in a few minutes. If the issue persists, contact support.'
                        : 'Unable to complete this request. Check your allowance and retry.'
            }`
          })
        } catch (updateErr: any) {
          console.error(
            '[ISSUE PLAN] Failed to update placeholder with error',
            {
              error: updateErr.message
            }
          )
        }
      }

      console.error('[ISSUE PLAN] Plan generation failed', {
        repo: repoFullName,
        issueNumber,
        error: err.message,
        stack: err.stack
      })
      throw err
    }
  }

  /**
   * Handle !prix fix command
   * FIXED: Uses PR context helper to support both pull_request and issue_comment events
   */
  async function handleFixCommand(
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

    // Use PR context helper for safe access
    const prContext = getPRContext(context)

    // Debug logging for fix pipeline context
    console.log('FIX_PIPELINE_CONTEXT', {
      event: prContext.eventType,
      issueNumber: prContext.issueNumber,
      prNumber: prContext.prNumber,
      hasPullRequestObject: prContext.hasPullRequestObject,
      isValid: prContext.isValid
    })

    console.log('[ISSUE COMMAND] Processing fix command', {
      repo: repoFullName,
      issueNumber,
      isPR,
      commenter
    })

    // Validate PR context
    if (!prContext.isValid || prContext.prNumber === null) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '❌ Unable to determine pull request context for automated fixes.'
      })
      console.error('[ISSUE COMMAND] Invalid PR context for fix command', {
        repo: repoFullName,
        issueNumber,
        prContext
      })
      return
    }

    // Only allow fix on PRs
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
      // Authorization check: only PR author, repo owner, or collaborators
      const prAuthor =
        payload.issue?.user?.login || payload.pull_request?.user?.login
      const repoOwner = payload.repository?.owner?.login

      console.log('[ISSUE COMMAND] Authorization check', {
        commenter,
        prAuthor,
        repoOwner
      })

      if (commenter !== prAuthor && commenter !== repoOwner) {
        // Check if commenter is a collaborator
        try {
          const {data: permission} =
            await context.octokit.repos.getCollaboratorPermissionLevel({
              owner: repo.owner,
              repo: repo.repo,
              username: commenter
            })

          const isAdminOrMaintainer = ['admin', 'maintain', 'write'].includes(
            permission.permission
          )
          if (!isAdminOrMaintainer) {
            await context.octokit.issues.createComment({
              owner: repo.owner,
              repo: repo.repo,
              issue_number: issueNumber,
              body: '❌ You do not have permission to trigger automated fixes for this pull request.'
            })
            console.log('[ISSUE COMMAND] Unauthorized fix attempt', {commenter})
            return
          }
        } catch (permErr) {
          // If we can't check permissions, deny
          await context.octokit.issues.createComment({
            owner: repo.owner,
            repo: repo.repo,
            issue_number: issueNumber,
            body: '❌ You do not have permission to trigger automated fixes for this pull request.'
          })
          console.log(
            '[ISSUE COMMAND] Unauthorized fix attempt (permission check failed)',
            {commenter}
          )
          return
        }
      }

      // Consolidated Eligibility Check (Consumption + Repo Selection + Private Repo)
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
        console.log('[ISSUE COMMAND] Fix ineligible', {
          repo: repoFullName,
          reason: eligibility.reason
        })
        return
      }

      const fixWarning = eligibility.warning

      // Create a safe, isolated execution context
      await als.run(
        {
          probotContext: context,
          octokit: context.octokit,
          repo: context.repo()
        },
        async () => {
          setOctokit(context.octokit)

          // Declare workingDir at top of scope for cleanup in finally block
          let workingDir: string | undefined
          let askpassPath: string | undefined
          let prevGitAskpass: string | undefined

          // Post loading comment
          const loadingComment = await context.octokit.issues.createComment({
            owner: repo.owner,
            repo: repo.repo,
            issue_number: issueNumber,
            body: '🔄 Generating automated fixes... This may take a moment.'
          })

          try {
            await admit(context,'fix')

            // Initialize bot for LLM calls
            const options = getOptionsFn()

            // CRITICAL: Set createRemedyPR to true to bypass event type check in review.ts
            // This allows !prix fix to run from issue_comment events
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
            const bot = new Bot(options, aiOptions, fixFallbacks)

            // ARCHITECTURE FIX: Parse existing review comments instead of rerunning audit
            // This ensures we use the SAME issues that were actually posted to GitHub
            console.log(
              '[ISSUE COMMAND] Parsing existing review comments for fixes...'
            )
            const existingSuggestions = await parseExistingReviewComments(
              context.octokit,
              repo.owner,
              repo.repo,
              prContext.prNumber!
            )

            console.log('[ISSUE COMMAND] Parsed existing suggestions:', {
              count: existingSuggestions.length,
              suggestions: existingSuggestions.map(s => ({
                file: s.filename,
                line: s.startLine,
                severity: s.severity
              }))
            })

            // CRITICAL FIX: Fetch full PR metadata for remedy PR creation
            // issue_comment events don't have context.payload.pull_request
            console.log(
              `[ISSUE COMMAND] Fetching PR #${prContext.prNumber} metadata...`
            )
            const {data: prData} = await context.octokit.pulls.get({
              owner: repo.owner,
              repo: repo.repo,
              pull_number: prContext.prNumber!
            })
            console.log(
              `[ISSUE COMMAND] PR metadata fetched: ${prData.title} (base: ${prData.base.ref}, head: ${prData.head.sha.substring(0, 7)})`
            )

            // CRITICAL FIX: Checkout repository for git operations
            // issue_comment events don't have a checked-out repo like pull_request events do
            const tempDir = join(
              tmpdir(),
              `prix-fix-${repo.owner}-${repo.repo}-${prContext.prNumber}-${Date.now()}`
            )
            let token: string | undefined

            if (existingSuggestions.length > 0) {
              console.log(
                `[ISSUE COMMAND] Checking out repository to ${tempDir}...`
              )
              try {
                // Get installation token for cloning
                const installationId = context.payload.installation?.id
                if (!installationId) {
                  throw new Error('No installation ID found in payload')
                }

                const tokenResp =
                  await context.octokit.apps.createInstallationAccessToken({
                    installation_id: installationId
                  })
                token = tokenResp.data.token

                // Create temp directory
                const {mkdirSync, existsSync, writeFileSync} = await import('fs')
                if (existsSync(tempDir)) {
                  rmSync(tempDir, {recursive: true, force: true})
                }
                mkdirSync(tempDir, {recursive: true})

                // SECURITY: Use GIT_ASKPASS instead of embedding token in clone URL
                // Write askpass outside tempDir so git clone '.' sees an empty target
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
                console.log(
                  `[ISSUE COMMAND] Cloning ${repo.owner}/${repo.repo}...`
                )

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

                // Fetch and checkout the specific commit from the HEAD repo (could be a fork)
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

                // Configure git user for commits
                prixSpawn(
                  'git',
                  ['config', 'user.name', 'github-actions[bot]'],
                  {cwd: tempDir}
                )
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
                console.log(
                  `[ISSUE COMMAND] Repository checked out successfully to ${workingDir}`
                )

                // Update ALS context with workingDir for createRemedyPR
                const currentStore = als.getStore()
                if (currentStore) {
                  ;(currentStore as any).workingDir = workingDir
                }
              } catch (checkoutErr: any) {
                console.error(
                  `[ISSUE COMMAND] Failed to checkout repo: ${checkoutErr.message}`
                )
                // Update loading comment with error
                await context.octokit.issues.updateComment({
                  owner: repo.owner,
                  repo: repo.repo,
                  comment_id: loadingComment.data.id,
                  body: `❌ Failed to checkout repository: ${checkoutErr.message}`
                })
                return
              }
            }

            // Create remedy PR if we have suggestions
            let prResult:
              | {
                  success: boolean
                  prNumber?: number
                  prUrl?: string
                  branchName?: string
                  error?: string
                }
              | undefined

            // Hoisted counters for accurate fix reporting across scopes
            let successfullyFixedCount = 0
            let skippedCount = 0

            if (existingSuggestions.length > 0) {
              console.log(
                '[ISSUE COMMAND] Creating remedy PR with parsed suggestions...'
              )

              // Ensure workingDir is set before proceeding
              if (!workingDir) {
                throw new Error(
                  'Working directory not initialized - repository checkout failed'
                )
              }

              // =============================================================================
              // NEW AI AUTOFIX PIPELINE: Generate remedies via LLM for issues without fixes
              // =============================================================================
              console.log(
                `[AUTOFIX] Generating LLM remedies for ${existingSuggestions.length} issues...`
              )

              const heavyBot = new Bot(options, aiOptions)
              const enhancedSuggestions = []

              // Prepare issues for grouped processing
              const issuesToProcess = []
              const suggestionsWithRemedies = []

              for (const suggestion of existingSuggestions) {
                // Skip if already has a remedy from the comment
                if (suggestion.remedy && suggestion.remedy.length > 10) {
                  console.log(
                    `[AUTOFIX] Skipping ${suggestion.filename}:${suggestion.startLine} - already has remedy`
                  )
                  suggestionsWithRemedies.push(suggestion)
                  continue
                }

                // Parse into structured issue
                const issue = parseReviewToIssue(
                  suggestion.description?.split(':')[0] || 'Fix needed',
                  suggestion.description || 'Fix this issue',
                  suggestion.severity || 'minor',
                  suggestion.filename,
                  suggestion.startLine,
                  suggestion.endLine
                )

                // Check if autofixable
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
                  console.log(
                    `[AUTOFIX] Skipping ${issue.category}/${issue.severity} issue - not autofixable`
                  )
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

              // Process issues GROUPED BY FUNCTION (prevents patching conflicts!)
              console.log(
                `[AUTOFIX] Processing ${issuesToProcess.length} issues in function groups...`
              )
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
                  `[AUTOFIX] Direct patching failed (likely a fork permission issue):`,
                  e
                )
                // Fallback: Continue without direct patches, createRemedyPR will still work
                autofixResults = issuesToProcess.map(() => ({
                  success: false,
                  error: 'Direct patching failed (fork permission)'
                }))
              }

              // Map results back to suggestions
              for (let i = 0; i < issuesToProcess.length; i++) {
                const {originalSuggestion} = issuesToProcess[i]
                const result = autofixResults[i]

                if (
                  result.success &&
                  'patchResult' in result &&
                  result.patchResult?.patchedCode
                ) {
                  const patch = result.patchResult
                  console.log(
                    `[AUTOFIX] ✓ Generated fix for ${originalSuggestion.filename}:${originalSuggestion.startLine}`
                  )

                  // Extract the changed content as the remedy
                  if (!patch.originalCode || !patch.patchedCode) {
                    console.log(`[AUTOFIX] Missing code in patch result`)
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
                      endLine:
                        patch.appliedEndLine || originalSuggestion.endLine,
                      remedy: changedContent,
                      fullPatchedContent: patch.patchedCode
                    })
                  } else {
                    enhancedSuggestions.push(originalSuggestion)
                  }
                } else {
                  console.log(
                    `[AUTOFIX] ✗ Failed: ${result.error || 'Unknown'}`
                  )
                  enhancedSuggestions.push(originalSuggestion)
                }
              }

              // Add suggestions that already had remedies
              enhancedSuggestions.push(...suggestionsWithRemedies)

              console.log(
                `[AUTOFIX] Enhanced ${enhancedSuggestions.length} suggestions with LLM-generated fixes`
              )

              // Compute actual count of successfully fixed issues (has remedy or full patch)
              successfullyFixedCount = enhancedSuggestions.filter(
                s => (s.remedy && s.remedy.length > 0) || s.fullPatchedContent
              ).length
              skippedCount = existingSuggestions.length - successfullyFixedCount
              console.log(
                `[AUTOFIX] Successfully fixed: ${successfullyFixedCount}, skipped: ${skippedCount}`
              )

              // Use enhanced suggestions (with LLM fixes) for PR creation
              prResult = await createRemedyPR({
                suggestions: enhancedSuggestions,
                options,
                prData: {
                  number: prData.number,
                  baseBranch: prData.base.ref,
                  headSHA: prData.head.sha,
                  owner: repo.owner,
                  repo: repo.repo
                }
              })
              console.log(
                '[ISSUE COMMAND] Remedy PR creation result:',
                prResult
              )
            } else {
              console.log(
                '[ISSUE COMMAND] No suggestions found in existing review comments'
              )
            }

            // CRITICAL FIX: Proper success/failure validation
            // Only post success if PR was actually created with html_url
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

            console.log('[ISSUE COMMAND] Fix generation completed', {
              repo: repoFullName,
              quota: eligibility.usageUsed
            })
          } catch (fixErr: any) {
            // Update loading comment with error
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
                console.log(
                  `[ISSUE COMMAND] Cleaned up GIT_ASKPASS script: ${askpassPath}`
                )
              } catch (cleanupErr: any) {
                console.warn(
                  `[ISSUE COMMAND] Failed to cleanup askpass: ${cleanupErr.message}`
                )
              }
            }
            // CRITICAL: Cleanup temp directory to avoid disk space issues
            if (workingDir) {
              try {
                rmSync(workingDir, {recursive: true, force: true})
                console.log(
                  `[ISSUE COMMAND] Cleaned up temp directory: ${workingDir}`
                )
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

  /**
   * Handle !prix review command (Pro-only forced review for oversized PRs)
   */
  async function handleReviewCommand(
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

    console.log('[ISSUE COMMAND] Processing review command', {
      repo: repoFullName,
      issueNumber,
      isPR,
      commenter
    })

    // Only allow review on PRs
    if (!isPR) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '⚠️ `!prix review` is only available on Pull Requests, not Issues.'
      })
      return
    }

    if(commenter!==payload.repository.owner.login){
      const permission=await context.octokit.repos.getCollaboratorPermissionLevel({...repo,username:commenter}).catch(()=>null)
      if(!['admin','maintain','write'].includes(permission?.data.permission)) return
    }
    let userPlan = 'free'
    try {
      const isPrivate = payload.repository.private
      const eligibility = await verifyEligibility(
        context.payload.repository.owner.id,
        repoFullName,
        isPrivate,
        'review'
      )
      userPlan = eligibility.plan

      if (!eligibility.eligible) {
        await context.octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: issueNumber,
          body: eligibility.reason || 'Review unavailable'
        })
        return
      }

      if (!['pro','pro_plus','team'].includes(userPlan)) {
        await context.octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: issueNumber,
          body: '❌ `!prix review` is only available for **Pro** users.\n\n🚀 **Upgrade to Pro** → https://www.prixai.xyz/dashboard/settings/billing'
        })
        return
      }
    } catch (eligibilityErr: any) {
      app.log.error(
        `Eligibility check failed for review command: ${eligibilityErr.message}`
      )
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '❌ Could not verify your plan. Please try again later.'
      })
      return
    }

    // Post "Reviewing..." placeholder
    const placeholder = await context.octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body: '⏳ **Force Reviewing this PR...**\n\nThis PR exceeded the auto-review size threshold but is being reviewed because you used `!prix review`.'
    })

    console.log('[ISSUE COMMAND] Starting force review', {
      repo: repoFullName,
      prNumber: issueNumber,
      plan: userPlan
    })

    try {
      const options = getOptionsFn()
      const prompts = new Prompts()

      await als.run({probotContext:context,octokit:context.octokit,repo:context.repo()},async()=>{
        const result=await runAudit(context,options,prompts,userPlan,true)
        if(result.skipped) throw new Error('Review skipped')
        await logAuditCompletion(context.payload.repository.owner.id,repoFullName,issueNumber,result.metrics)
      })

      // Update placeholder with success message
      await context.octokit.issues.updateComment({
        owner: repo.owner,
        repo: repo.repo,
        comment_id: placeholder.data.id,
        body: '✅ **Force Review Complete** — Review results are posted above.'
      })

      console.log('[ISSUE COMMAND] Force review completed', {
        repo: repoFullName,
        prNumber: issueNumber
      })
    } catch (err: any) {
      app.log.error(`Force review failed: ${err.message}`)
      // Update placeholder with error
      try {
        await context.octokit.issues.updateComment({
          owner: repo.owner,
          repo: repo.repo,
          comment_id: placeholder.data.id,
          body: '❌ **Force Review Failed**\n\nAn error occurred during the review. Please try again or contact support@prixai.xyz'
        })
      } catch (updateErr) {
        // Ignore update errors
      }
    }
  }

  /**
   * Handle !prix merge command (conflict resolution PR creator)
   * Default: helper PR into head branch (same-repo) or new PR into base (forks / --new-pr).
   */
  async function handleMergeCommand(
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

    if (!isPR) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '⚠️ `!prix merge` is only available on Pull Requests, not Issues.'
      })
      return
    }

    // Authorization: PR author, repo owner, or collaborator with write/maintain/admin
    const prAuthor = payload.issue?.user?.login || payload.pull_request?.user?.login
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
            body: '❌ You do not have permission to resolve merge conflicts on this pull request.'
          })
          return
        }
      } catch {
        await context.octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: issueNumber,
          body: '❌ You do not have permission to resolve merge conflicts on this pull request.'
        })
        return
      }
    }

    const installationId = Number(payload.installation?.id || 0)
    if (!installationId) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '❌ Missing GitHub App installation context. Please reinstall or reconnect PRIX.'
      })
      return
    }

    // Pre-flight PR inspection BEFORE consuming quota
    let prData: any
    try {
      prData = await fetchPullRequestWithMergeable(
        context.octokit,
        repo.owner,
        repo.repo,
        issueNumber
      )
    } catch (err: any) {
      app.log.error(`Failed to fetch PR #${issueNumber} for !prix merge: ${err.message}`)
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '❌ Could not inspect this pull request on GitHub. Please retry in a moment.'
      })
      return
    }

    const settings = await readConfig(context.octokit,repo,prData.base.sha).catch(()=>null)
    if (!settings?.config.features.merge_resolution) {
      await context.octokit.issues.createComment({...repo,issue_number:issueNumber,
        body:settings?'Merge resolution is disabled in the base .prix.yml.':'Could not validate the base .prix.yml. Check settings before retrying.'})
      return
    }
    if (prData.state !== 'open') {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: 'ℹ️ This pull request is already closed or merged.'
      })
      return
    }

    if (prData.mergeable === null) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '⏳ GitHub is still computing mergeability for this PR. Please re-run `!prix merge` in a few seconds.'
      })
      return
    }

    if (prData.mergeable === true) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: '✅ This pull request has **no merge conflicts** and is already clean to merge.'
      })
      return
    }

    const forceNewPr = parsed.args.some(a => a.toLowerCase() === '--new-pr')
    const isFork =
      Boolean(prData.head?.repo?.fork) ||
      Boolean(
        prData.head?.repo?.full_name &&
          prData.head.repo.full_name.toLowerCase() !== repoFullName.toLowerCase()
      )
    const {targetMode, targetBranch} = chooseTargetMode({
      isFork,
      forceNewPr,
      headRef: prData.head.ref,
      baseRef: prData.base.ref
    })

    // Non-locking quota pre-check before claiming DB lock
    const eligibility = await verifyEligibility(
      payload.repository.owner.id,
      repoFullName,
      payload.repository.private,
      'fix'
    )
    if (!eligibility.eligible) {
      await context.octokit.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: issueNumber,
        body: `❌ **Merge Resolution Ineligible**: ${eligibility.reason}${
          eligibility.usageUsed !== undefined
            ? `\n\nUsage: ${eligibility.usageUsed}/${eligibility.usageLimit} units used.`
            : ''
        }`
      })
      return
    }

    const claim = await claimMergeResolution({
      githubId: Number(payload.repository.owner.id),
      repoFullName,
      prNumber: issueNumber,
      headSha: prData.head.sha,
      baseSha: prData.base.sha,
      targetMode,
      targetBranch
    })

    if (!claim.claimed) {
      const existing = claim.existing
      if (existing?.status === 'completed' && existing.resolutionPrUrl) {
        await context.octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: issueNumber,
          body: `ℹ️ A conflict-free resolution PR was already created for these exact commits: ${existing.resolutionPrUrl}`
        })
      } else {
        await context.octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: issueNumber,
          body: '⏳ A `!prix merge` resolution is already running for this PR. Please wait for it to finish.'
        })
      }
      return
    }

    const resolutionId = claim.resolutionId!
    const startedAt = Date.now()
    const loadingComment = await context.octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body:
        targetMode === 'head_branch'
          ? `🔀 Analyzing merge conflicts against \`${prData.base.ref}\` and preparing a helper PR into \`${targetBranch}\`...`
          : `🔀 Analyzing merge conflicts against \`${prData.base.ref}\` and preparing a conflict-free PR into \`${targetBranch}\`...`
    }).catch(async (err: unknown) => {
      await finalizeMergeResolution(resolutionId, {
        status: 'failed', targetMode, targetBranch, files: [], error: 'Unable to post progress comment.'
      })
      throw err
    })

    trackEvent('MERGE_RESOLUTION_STARTED', {
      issueNumber,
      repo: repoFullName,
      targetMode,
      commenter
    })

    try {
      await als.run(
        {
          probotContext: context,
          octokit: context.octokit,
          repo: context.repo()
        },
        async () => {
          setOctokit(context.octokit)
          const admittedPlan = await admit(context, 'fix')
          const options = getOptionsFn()
          const isPaidUser = admittedPlan !== 'free' && admittedPlan !== 'none'
          const mergeModel = isPaidUser
            ? Options.PAID_PRIMARY_MODEL
            : options.lightModel
          const mergeFallbacks = isPaidUser
            ? Options.PAID_AUTOFIX_FALLBACKS
            : undefined
          const bot = new Bot(options, new AIOptions(mergeModel, null), mergeFallbacks)

          const result = await runMergeResolution({
            octokit: context.octokit,
            installationId,
            owner: repo.owner,
            repo: repo.repo,
            prData,
            targetMode,
            targetBranch,
            bot
          })

          await finalizeMergeResolution(resolutionId, result)

          const meter = als.getStore()?.meter
          await logAuditCompletion(
            Number(payload.repository.owner.id),
            repoFullName,
            issueNumber,
            {
              operationType: 'merge',
              modelUsed: meter?.model || bot.getCurrentModel(),
              tokensUsed: meter?.tokens || 0,
              costUsd: meter?.cost || 0,
              durationMs: Date.now() - startedAt
            }
          ).catch(logErr => {
            app.log.error(`Failed to log merge audit completion: ${logErr.message}`)
          })

          await context.octokit.issues.updateComment({
            owner: repo.owner,
            repo: repo.repo,
            comment_id: loadingComment.data.id,
            body: formatResolutionSummary(result, issueNumber)
          })

          if (eligibility.warning) {
            await context.octokit.issues.createComment({
              owner: repo.owner,
              repo: repo.repo,
              issue_number: issueNumber,
              body: eligibility.warning
            })
          }

          trackEvent('MERGE_RESOLUTION_COMPLETED', {
            repo: repoFullName,
            prNumber: issueNumber,
            status: result.status,
            targetMode,
            files: result.files.length
          })
        }
      )
    } catch (err: any) {
      await finalizeMergeResolution(resolutionId, {
        status: 'failed',
        targetMode,
        targetBranch,
        files: [],
        error: 'Merge resolution failed.'
      }).catch(() => undefined)

      const safeMessage =
        err instanceof AllModelsFailedError
          ? 'Our AI servers are currently experiencing high demand. Please try again in a few minutes.'
          : 'Unexpected error while resolving merge conflicts.'

      await context.octokit.issues
        .updateComment({
          owner: repo.owner,
          repo: repo.repo,
          comment_id: loadingComment.data.id,
          body: `❌ **Merge conflict resolution failed**\n\n${safeMessage}\n\n*Your branches were left untouched.*`
        })
        .catch(() => undefined)

      Sentry?.captureException?.(err, {extra: {issueNumber, repo: repoFullName}})
      trackError(err, {issueNumber, repo: repoFullName, flow: 'merge_resolve'})
    }
  }

  /**
   * Handle !prix help command
   */
  async function handleHelpCommand(
    context: any,
    isPR: boolean,
    repoFullName: string,
    issueNumber: number
  ): Promise<void> {
    const repo = context.repo()

    const helpMessage = `## 🤖 Prix AI Commands

### Available Commands

**On Issues:**
- \`!prix plan\` - Generate an implementation plan for the issue

**On Pull Requests:**
- \`!prix ci --fix\` - Propose a one-line compiler or lint repair for review. Pro or higher, one fix allowance. Use \`!prix ci --approve COMMENT_ID\` to open a draft PR.
- \`!prix verify [--full] [--test COMMENT_ID]\` - Compare pinned revisions in isolated workers. Pro or higher, one operation. Cancel from the dashboard.
- \`!prix readiness\` - Recheck GitHub status and show the latest verification report without spending another operation.
- \`!prix test\` - Propose tests. Choose one of \`--unit\`, \`--integration\`, \`--edge-cases\` or \`--coverage\`. Uses one fix allowance.
- \`!prix config\` - Show effective base settings (write access required).
- Reply to a PRIX finding with \`!prix triage fixed reason\` or \`!prix triage reopen reason\` to track follow-ups.
- \`!prix ci\` - Diagnose GitHub Actions failures (write access required). Add \`--explain\` for details. No AI quota used.
- \`!prix fix\` - Generate automated fixes for the PR (requires authorization)
- \`!prix merge\` - Resolve merge conflicts via a helper PR (\`--new-pr\` to open a fresh PR against base)
- \`!prix review\` - Force review of oversized PRs (Pro only)
- \`!prix plan\` - Generate an implementation plan (coming soon)

### Authorization
- \`!prix fix\` and \`!prix merge\` can only be triggered by: PR author, repo owner, or collaborators with write access
- \`!prix review\` can only be triggered by Pro users
- \`!prix plan\` can only be triggered by the repository owner

---

> [Get Prix AI →](https://prixai.xyz)
`

    await context.octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body: helpMessage
    })

    console.log('[ISSUE COMMAND] Help message posted', {
      repo: repoFullName,
      issueNumber
    })
  }
}
