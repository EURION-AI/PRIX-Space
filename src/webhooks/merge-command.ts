import {Probot} from 'probot'
import {Options, AIOptions} from '../options'
import {readConfig} from '../prix-config'
import {als} from '../context'
import {setOctokit} from '../octokit'
import {Sentry} from '../monitoring/sentry'
import {trackEvent, trackError} from '../analytics/events'
import {verifyEligibility, logAuditCompletion, admit} from '../eligibility'
import {Bot, AllModelsFailedError} from '../bot'
import {type ParsedCommand} from '../command-parser'
import {
  chooseTargetMode,
  claimMergeResolution,
  fetchPullRequestWithMergeable,
  finalizeMergeResolution,
  formatResolutionSummary,
  runMergeResolution
} from '../merge-resolver'

export async function handleMergeCommand(
  app: Probot,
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

  let prData: any
  try {
    prData = await fetchPullRequestWithMergeable(
      context.octokit,
      repo.owner,
      repo.repo,
      issueNumber
    )
  } catch (err: any) {
    app.log.error(
      `Failed to fetch PR #${issueNumber} for !prix merge: ${err.message}`
    )
    await context.octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body: '❌ Could not inspect this pull request on GitHub. Please retry in a moment.'
    })
    return
  }

  const settings = await readConfig(
    context.octokit,
    repo,
    prData.base.sha
  ).catch(() => null)
  if (!settings?.config.features.merge_resolution) {
    await context.octokit.issues.createComment({
      ...repo,
      issue_number: issueNumber,
      body: settings
        ? 'Merge resolution is disabled in the base .prix.yml.'
        : 'Could not validate the base .prix.yml. Check settings before retrying.'
    })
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
  const loadingComment = await context.octokit.issues
    .createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: issueNumber,
      body:
        targetMode === 'head_branch'
          ? `🔀 Analyzing merge conflicts against \`${prData.base.ref}\` and preparing a helper PR into \`${targetBranch}\`...`
          : `🔀 Analyzing merge conflicts against \`${prData.base.ref}\` and preparing a conflict-free PR into \`${targetBranch}\`...`
    })
    .catch(async (err: unknown) => {
      await finalizeMergeResolution(resolutionId, {
        status: 'failed',
        targetMode,
        targetBranch,
        files: [],
        error: 'Unable to post progress comment.'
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
        const bot = new Bot(
          options,
          new AIOptions(mergeModel, null),
          mergeFallbacks
        )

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
          app.log.error(
            `Failed to log merge audit completion: ${logErr.message}`
          )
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
