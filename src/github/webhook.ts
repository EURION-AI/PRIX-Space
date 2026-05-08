/**
 * GITHUB WEBHOOK HANDLER
 *
 * Probot webhook integration for pull request events.
 */

import {Probot} from 'probot'
import {runReview} from '../core/review'
import {als} from '../context'

export function setupWebhook(app: Probot): void {
  app.on('pull_request', async (context) => {
    // Skip if PR is closed
    if (context.payload.action === 'closed') {
      return
    }

    // Skip if PR is a draft
    if (context.payload.pull_request?.draft) {
      return
    }

    // Skip if PR was created by a bot
    const pr = context.payload.pull_request
    const botLabels = ['prix-generated', 'ai-remedy', 'ai-generated']
    const isBotPR =
      pr?.user?.type === 'Bot' ||
      pr?.labels?.some((label: any) => botLabels.includes(label.name))

    if (isBotPR) {
      return
    }

    // Set up ALS context and run review
    const repo = context.repo()
    await als.run(
      {
        probotContext: context,
        octokit: context.octokit,
        repo: {owner: repo.owner, repo: repo.repo}
      },
      async () => {
        await runReview(context)
      }
    )
  })
}
