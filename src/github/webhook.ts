/**
 * GITHUB WEBHOOK HANDLER
 *
 * Probot webhook integration for pull request events.
 */

import {Probot} from 'probot'
import {runReview} from '../core/review'
import {ReviewContext} from '../core/types'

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

    // Extract explicit typed context
    const reviewContext: ReviewContext = {
      owner: context.payload.repository.owner.login,
      repo: context.payload.repository.name,
      pullNumber: pr.number,
      installationId: context.payload.installation?.id || 0,
      headSha: pr.head.sha,
      baseSha: pr.base.sha
    }

    // Run review with explicit context
    await runReview(reviewContext)
  })
}
