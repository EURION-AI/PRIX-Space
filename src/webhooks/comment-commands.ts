import {Probot} from 'probot'
import {Options} from '../options'
import {handleCiCommand} from '../ci-command'
import {handleTestCommand} from '../test-command'
import {handleVerify} from '../verification/github'
import {handleIntelligenceCommand} from '../intelligence/commands'
import {handleConnectedCommand} from '../connected/commands'
import {handleAutonomousCommand} from '../autonomous/commands'
import {handleBacklogCommand} from '../backlog/commands'
import {ConfigError} from '../prix-config'
import {Prompts} from '../prompts'
import {run as runAudit} from '../review'
import {run as runChat} from '../review-comment'
import {als} from '../context'
import {setOctokit} from '../octokit'
import {triage} from '../follow-ups'
import {Sentry} from '../monitoring/sentry'
import {trackEvent, trackError} from '../analytics/events'
import {verifyEligibility, logAuditCompletion} from '../eligibility'
import {parsePrixCommand, isBotComment} from '../command-parser'
import {enqueueTask} from '../queue'
import {handlePlanCommand} from './plan-command'
import {handleFixCommand} from './fix-command'
import {handleMergeCommand} from './merge-command'
import {formatSkippedReviewComment} from '../review/review-policy'

export {formatSkippedReviewComment}

export function registerCommentCommandListeners(
  app: Probot,
  getOptions: () => Options
): void {
  // Review comment replies & !prix triage / !prix fix hints
  app.on('pull_request_review_comment.created', async context => {
    const {queued, error: queueError} = await enqueueTask(async () => {
      const {payload} = context
      const commentId = payload.comment.id
      const prNumber = payload.pull_request?.number
      const repo = context.repo()
      const commentBody = payload.comment.body || ''
      const commenter = payload.comment.user?.login
      const repoFullName = `${repo.owner}/${repo.repo}`

      if (isBotComment(commenter)) return

      const parsed = parsePrixCommand(commentBody)
      if (parsed.command === 'triage') {
        await triage(context, parsed.args).catch(() =>
          app.log.warn('Could not record follow-up')
        )
        return
      }
      if (parsed.isPrixCommand && parsed.command === 'fix') {
        await context.octokit.rest.pulls.createReplyForReviewComment({
          owner: repo.owner,
          repo: repo.repo,
          pull_number: prNumber,
          comment_id: commentId,
          body: 'Please post `!prix fix` in the main pull request conversation to request fixes.'
        })
        return
      }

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
        await als.run(
          {
            probotContext: context,
            octokit: context.octokit,
            repo: context.repo()
          },
          async () => {
            setOctokit(context.octokit)
            await runChat(context, options, prompts)
            trackEvent('CHAT_REPLY_COMPLETED', {
              commentId,
              prNumber,
              repo: repoFullName
            })
          }
        )
      } catch (err: any) {
        Sentry?.captureException?.(err, {extra: {commentId, prNumber, repo}})
        trackError(err, {commentId, prNumber, repo, flow: 'chat_reply'})
        app.log.error(
          `Chat reply failed — comment ${commentId}: ${err.message}`
        )
      }
    })
    if (!queued) {
      app.log.warn(`[QUEUE] Review comment event dropped: ${queueError}`)
    }
  })

  // Unified Issue/PR Comment Command Router
  app.on('issue_comment', async context => {
    const {queued, error: queueError} = await enqueueTask(async () => {
      const {payload} = context
      const commentBody = payload.comment.body || ''
      const repo = context.repo()
      const issueNumber = payload.issue?.number
      const commenter = payload.comment.user?.login
      const repoFullName = `${repo.owner}/${repo.repo}`

      if (payload.action !== 'created') return
      if (isBotComment(commenter)) return

      const isPR = !!payload.issue?.pull_request
      const parsed = parsePrixCommand(commentBody)
      if (!parsed.isPrixCommand) return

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
            app,
            context,
            isPR,
            repoFullName,
            issueNumber,
            commenter,
            getOptions
          )
          break
        case 'readiness':
          if (parsed.args.includes('--release')) {
            await handleConnectedCommand(context, parsed).catch(() =>
              app.log.warn('Release readiness failed')
            )
            break
          }
          await handleVerify(context, parsed.args, true).catch(() =>
            app.log.warn('Verification could not be published')
          )
          break
        case 'verify':
          await handleVerify(context, parsed.args, false).catch(() =>
            app.log.warn('Verification could not be published')
          )
          break
        case 'impact':
        case 'contracts':
          await handleConnectedCommand(context, parsed).catch(() =>
            app.log.warn('Connected command failed')
          )
          break
        case 'heal':
        case 'implement':
        case 'completeness':
          await handleAutonomousCommand(context, parsed).catch(() =>
            app.log.warn('Autonomous command failed')
          )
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
          await handleBacklogCommand(context, parsed).catch(() =>
            app.log.warn('Backlog command failed')
          )
          break
        case 'audit':
        case 'remember':
        case 'ask':
        case 'docs':
          await handleIntelligenceCommand(context, parsed).catch(() =>
            app.log.warn('Intelligence command could not complete')
          )
          break
        case 'test':
        case 'config':
        case 'ci':
          try {
            if (parsed.command === 'ci') {
              await handleCiCommand(context, parsed.args, getOptions)
            } else {
              await handleTestCommand(context, parsed, getOptions)
            }
          } catch (e) {
            app.log.warn('Could not complete repository command')
            await context.octokit.issues
              .createComment({
                ...repo,
                issue_number: issueNumber,
                body:
                  e instanceof ConfigError
                    ? e.message
                    : 'PRIX could not complete this request. Check repository access and retry.'
              })
              .catch(() => {})
          }
          break
        case 'merge':
          await handleMergeCommand(
            app,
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
          await handleHelpCommand(context, repoFullName, issueNumber)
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
}

async function handleReviewCommand(
  app: Probot,
  context: any,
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
      body: '⚠️ `!prix review` is only available on Pull Requests, not Issues.'
    })
    return
  }

  if (commenter !== payload.repository.owner.login) {
    const permission = await context.octokit.repos
      .getCollaboratorPermissionLevel({...repo, username: commenter})
      .catch(() => null)
    if (!['admin', 'maintain', 'write'].includes(permission?.data.permission)) {
      return
    }
  }

  let userPlan = 'free'
  try {
    const eligibility = await verifyEligibility(
      context.payload.repository.owner.id,
      repoFullName,
      payload.repository.private,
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

    if (!['pro', 'pro_plus', 'team'].includes(userPlan)) {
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

  const placeholder = await context.octokit.issues.createComment({
    owner: repo.owner,
    repo: repo.repo,
    issue_number: issueNumber,
    body: '⏳ **Force Reviewing this PR...**\n\nRunning an explicit PRIX review requested with `!prix review`.'
  })

  try {
    const options = getOptionsFn()
    const prompts = new Prompts()
    let skippedMessage: string | null = null
    await als.run(
      {
        probotContext: context,
        octokit: context.octokit,
        repo: context.repo()
      },
      async () => {
        const result = await runAudit(context, options, prompts, userPlan, true)
        if (result.skipped) {
          skippedMessage = formatSkippedReviewComment(result.skipReason)
          return
        }
        await logAuditCompletion(
          context.payload.repository.owner.id,
          repoFullName,
          issueNumber,
          result.metrics
        )
      }
    )

    await context.octokit.issues.updateComment({
      owner: repo.owner,
      repo: repo.repo,
      comment_id: placeholder.data.id,
      body:
        skippedMessage ||
        '✅ **Force Review Complete** — Review results are posted above.'
    })
  } catch (err: any) {
    app.log.error(`Force review failed: ${err.message}`)
    await context.octokit.issues
      .updateComment({
        owner: repo.owner,
        repo: repo.repo,
        comment_id: placeholder.data.id,
        body: '❌ **Force Review Failed**\n\nAn error occurred during the review. Please try again or contact support@prixai.xyz'
      })
      .catch(() => {})
  }
}

async function handleHelpCommand(
  context: any,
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
- \`!prix fix\` - Fix all high-confidence non-breaking findings (one atomic commit per finding, gated by syntax/test/post-checks)
- \`!prix fix --all\` - Also attempt medium/low-confidence findings in a Draft PR (same rollback safety gates)
- \`!prix merge\` - Resolve merge conflicts via a helper PR (\`--new-pr\` to open a fresh PR against base)
- \`!prix review\` - Force review of oversized PRs (Pro only)
- \`!prix impact [--cross-repo]\` - Cross-repo impact analysis from the PR diff (Pro or higher)
- \`!prix contracts\` - Role-aware API contract check across linked repos (Pro or higher)
- \`!prix audit [--full|--architecture|--database|--performance|--dependencies]\` - Repository health audit
- \`!prix ask <question>\` - Citation-backed repository Q&A
- \`!prix docs [--readme|--api|--architecture|--changelog]\` - Managed documentation preview
- \`!prix remember <rule>\` - Propose persistent repository memory rule (Pro or higher)
- \`!prix heal\` / \`!prix implement\` - Owner-approved autonomous remediation / implementation plans (Pro / Pro+)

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
