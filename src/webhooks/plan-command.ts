import {Options, AIOptions} from '../options'
import {als} from '../context'
import {setOctokit} from '../octokit'
import {Sentry} from '../monitoring/sentry'
import {trackEvent, trackError} from '../analytics/events'
import {verifyEligibility, admit} from '../eligibility'
import {
  generatePlan,
  formatPlanAsComment,
  type PlanTier
} from '../issue-planner'
import {Bot, AllModelsFailedError} from '../bot'
import {type ParsedCommand} from '../command-parser'
import {completedPlans, repoLocks} from './state'

export async function handlePlanCommand(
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

  if (isPR) {
    await context.octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body: '⚠️ Issue planning is currently only available on GitHub Issues, not Pull Requests.'
    })
    return
  }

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
      repoLocks.delete(lockKey)
    }
  }, 0)

  console.log(
    '[ISSUE COMMAND] Webhook acknowledged, plan generation running async'
  )
}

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
  let tier: PlanTier = (plan as PlanTier) || 'free'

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

        tier = (await admit(context, 'plan')) as PlanTier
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

        let planComment = formatPlanAsComment(generatedPlan)
        if (planComment.length > 60000) {
          console.warn('[ISSUE PLAN] Plan too long, truncating', {
            originalLength: planComment.length
          })
          planComment =
            planComment.substring(0, 59000) + '\n\n... (truncated for length)'
        }

        if (placeholderCommentId) {
          try {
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

            trackEvent('ISSUE_PLAN_DELIVERED', {
              issueNumber,
              repo: repoFullName,
              tier,
              commentId: placeholderCommentId,
              planLength: planComment.length
            })
          } catch (editErr: any) {
            console.error(
              '[ISSUE PLAN] Failed to update placeholder comment',
              {commentId: placeholderCommentId, error: editErr.message}
            )
            const newComment = await context.octokit.issues.createComment({
              owner: repo.owner,
              repo: repo.repo,
              issue_number: issueNumber,
              body: planComment
            })
            trackEvent('ISSUE_PLAN_DELIVERED_FALLBACK', {
              issueNumber,
              repo: repoFullName,
              commentId: newComment.data.id
            })
          }
        }

        completedPlans.add(`${repoFullName}:${issueNumber}`)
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
        console.error('[ISSUE PLAN] Failed to update placeholder with error', {
          error: updateErr.message
        })
      }
    }
    throw err
  }
}
