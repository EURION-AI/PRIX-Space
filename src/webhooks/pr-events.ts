import {Probot} from 'probot'
import {rmSync} from 'fs'
import {join} from 'path'
import {tmpdir} from 'os'
import {Options} from '../options'
import {Prompts} from '../prompts'
import {run as runAudit, recordPROutcome} from '../review'
import {als} from '../context'
import {setOctokit} from '../octokit'
import {Sentry} from '../monitoring/sentry'
import {trackEvent, trackError} from '../analytics/events'
import {verifyEligibility, logAuditCompletion} from '../eligibility'
import {invalidateVerification} from '../verification/queue'
import {publishOrUpdateWalkthrough} from '../intelligence/walkthrough'
import {enqueueTask} from '../queue'
import {getPrLimit} from '../concurrency'
import {reviewedPRs} from './state'

export function registerPrEventListeners(
  app: Probot,
  getOptions: () => Options
): void {
  // Invalidate verification jobs on PR changes
  app.on(
    ['pull_request.synchronize', 'pull_request.edited', 'pull_request.closed'],
    async ctx => {
      const number = ctx.payload.pull_request.number
      await invalidateVerification(
        ctx.payload.repository.id,
        number,
        async () =>
          (await ctx.octokit.pulls.get({...ctx.repo(), pull_number: number}))
            .data
      ).catch(() => app.log.warn('Could not invalidate verification'))
    }
  )

  // PR Auto-Review + Walkthrough
  app.on(
    [
      'pull_request.opened',
      'pull_request.ready_for_review',
      'pull_request.synchronize',
      'pull_request.reopened'
    ],
    async context => {
      const {queued, error: queueError} = await enqueueTask(async () => {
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

          let userPlan = 'free'
          let usageWarning: string | undefined
          let skipReason: string | undefined
          const githubId = payload.repository.owner.id
          const repoFullName = payload.repository.full_name
          try {
            const eligibility = await verifyEligibility(
              githubId,
              repoFullName,
              payload.repository.private,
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

          if (skipReason) return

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
                  const auditResult = await runAudit(
                    context,
                    options,
                    prompts,
                    userPlan
                  )

                  const prReviewKey = `${repo.owner}/${repo.repo}:${prNumber}`
                  if (!auditResult.skipped) {
                    reviewedPRs.set(prReviewKey, payload.pull_request.head.sha)
                  }

                  if (!auditResult.skipped) {
                    trackEvent('PR_REVIEW_COMPLETED', {
                      prNumber,
                      repo: `${repo.owner}/${repo.repo}`
                    })

                    try {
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
                      app.log.warn(
                        `Walkthrough skipped: ${wtErr?.message || 'error'}`
                      )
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
            app.log.error(
              `PR audit failed — PR #${prNumber}: ${err.message || 'Unknown error'}`
            )
            console.error('PR_REVIEW_FAILED', {
              prNumber,
              repo,
              error: err.message || 'Unknown error'
            })
          }
        })
      })
      if (!queued) {
        app.log.warn(`[QUEUE] PR event dropped: ${queueError}`)
      }
    }
  )

  // PR Outcome Tracking (Learning Loop)
  app.on('pull_request.closed', async context => {
    const {payload} = context
    const pr = payload.pull_request
    const repo = context.repo()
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
}
