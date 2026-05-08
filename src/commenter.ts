// Removed @actions imports for Probot migration
const info = console.log
const warning = console.warn

import {octokit} from './octokit'

import {als} from './context'

export const context: any = new Proxy({} as any, {
  get(target, prop) {
    return (als.getStore()?.probotContext as any)[prop]
  }
})

export const repo: any = new Proxy({} as any, {
  get(target, prop) {
    return (als.getStore()?.repo as any)[prop]
  }
})

export const setCommenterContext = (_newContext: any) => {
  // context and repo are now Proxies
}

/**
 * PART 1: UTF-8 sanitize function - Remove invalid characters
 * Prevents character from appearing in UI
 */
export const sanitizeText = (str: string): string => {
  if (!str) return ''
  // Remove control chars except tab/newline, replace unknown chars
  return str
    .replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F-\x9F]/g, '')
    .replace(/\uFFFD/g, '⚠️')
}

// Hardcoded emoji for consistent rendering
export const ISSUE_ICON = '⚠️'

export const COMMENT_GREETING = `## 🤖 PRIX AI Review`

export const COMMENT_TAG =
  '<!-- This is an auto-generated comment by PRIX AI -->'

// Review timing tracking
let reviewStartTime: number | null = null

export const startReviewTimer = (): void => {
  reviewStartTime = Date.now()
}

export const getReviewDuration = (): string => {
  if (!reviewStartTime) return '0s'
  const duration = Math.round((Date.now() - reviewStartTime) / 1000)
  return duration < 60
    ? `${duration}s`
    : `${Math.floor(duration / 60)}m ${duration % 60}s`
}

export const PRIX_FOOTER = `---

💡 Fixed or reviewed by **PRIX AI**  
🚀 https://prixai.xyz`

export const COMMENT_REPLY_TAG =
  '<!-- This is an auto-generated reply by PRIX AI -->'

export const SUMMARIZE_TAG =
  '<!-- This is an auto-generated comment: summarize by PRIX AI -->'

export const IN_PROGRESS_START_TAG =
  '<!-- This is an auto-generated comment: summarize review in progress by PRIX AI -->'

export const IN_PROGRESS_END_TAG =
  '<!-- end of auto-generated comment: summarize review in progress by PRIX AI -->'

export const DESCRIPTION_START_TAG =
  '<!-- This is an auto-generated comment: release notes by PRIX AI -->'
export const DESCRIPTION_END_TAG =
  '<!-- end of auto-generated comment: release notes by PRIX AI -->'

export const RAW_SUMMARY_START_TAG = `<!-- This is an auto-generated comment: raw summary by PRIX AI -->
<!--
`
export const RAW_SUMMARY_END_TAG = `-->
<!-- end of auto-generated comment: raw summary by PRIX AI -->`

export const SHORT_SUMMARY_START_TAG = `<!-- This is an auto-generated comment: short summary by PRIX AI -->
<!--
`

export const SHORT_SUMMARY_END_TAG = `-->
<!-- end of auto-generated comment: short summary by PRIX AI -->`

export const COMMIT_ID_START_TAG = '<!-- commit_ids_reviewed_start -->'
export const COMMIT_ID_END_TAG = '<!-- commit_ids_reviewed_end -->'

export class Commenter {
  // Track commits we've reviewed to prevent duplicate comments
  private reviewedCommits: Set<string> = new Set()

  /**
   * Check if we've already reviewed this commit to prevent duplicates
   */
  async hasReviewedCommit(
    pullNumber: number,
    commitId: string
  ): Promise<boolean> {
    if (this.reviewedCommits.has(commitId)) {
      return true
    }

    // Check GitHub for existing bot reviews on this commit
    try {
      const reviews = await octokit.pulls.listReviews({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber
      })

      const botReviewOnCommit = reviews.data.find(
        (r: any) =>
          r.user?.login?.includes('bot') &&
          r.body?.includes(COMMENT_TAG) &&
          r.body?.includes(commitId.substring(0, 7))
      )

      if (botReviewOnCommit) {
        this.reviewedCommits.add(commitId)
        return true
      }
    } catch (e) {
      warning(`Failed to check existing reviews: ${e}`)
    }

    return false
  }

  /**
   * @param mode Can be "create", "replace". Default is "replace".
   */
  async comment(message: string, tag: string, mode: string) {
    let target: number
    if (context.payload.pull_request != null) {
      target = context.payload.pull_request.number
    } else if (context.payload.issue != null) {
      target = context.payload.issue.number
    } else {
      warning(
        'Skipped: context.payload.pull_request and context.payload.issue are both null'
      )
      return
    }

    if (!tag) {
      tag = COMMENT_TAG
    }

    const body = `${COMMENT_GREETING}

${message}

${PRIX_FOOTER}

${tag}`

    if (mode === 'replace') {
      // Try to find and update existing comment
      try {
        const comments = await octokit.issues.listComments({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: target
        })
        const existingComment = comments.data.find(
          c => c.body && c.body.includes(tag)
        )
        if (existingComment) {
          await octokit.issues.updateComment({
            owner: repo.owner,
            repo: repo.repo,
            comment_id: existingComment.id,
            body
          })
          return
        }
      } catch (e) {
        warning(`Failed to find existing comment: ${e}`)
      }
    }

    // Create new comment
    await octokit.issues.createComment({
      owner: repo.owner,
      repo: repo.repo,
      issue_number: target,
      body
    })
  }

  getContentWithinTags(content: string, startTag: string, endTag: string) {
    const start = content.indexOf(startTag)
    const end = content.indexOf(endTag)
    if (start >= 0 && end >= 0) {
      return content.slice(start + startTag.length, end)
    }
    return ''
  }

  removeContentWithinTags(content: string, startTag: string, endTag: string) {
    const start = content.indexOf(startTag)
    const end = content.lastIndexOf(endTag)
    if (start >= 0 && end >= 0) {
      return content.slice(0, start) + content.slice(end + endTag.length)
    }
    return content
  }

  getRawSummary(summary: string) {
    return this.getContentWithinTags(
      summary,
      RAW_SUMMARY_START_TAG,
      RAW_SUMMARY_END_TAG
    )
  }

  getShortSummary(summary: string) {
    return this.getContentWithinTags(
      summary,
      SHORT_SUMMARY_START_TAG,
      SHORT_SUMMARY_END_TAG
    )
  }

  getDescription(description: string) {
    return this.removeContentWithinTags(
      description,
      DESCRIPTION_START_TAG,
      DESCRIPTION_END_TAG
    )
  }

  getReleaseNotes(description: string) {
    const releaseNotes = this.getContentWithinTags(
      description,
      DESCRIPTION_START_TAG,
      DESCRIPTION_END_TAG
    )
    return releaseNotes.replace(/(^|\n)> .*/g, '')
  }

  async updateDescription(pullNumber: number, message: string) {
    // add this response to the description field of the PR as release notes by looking
    // for the tag (marker)
    try {
      // get latest description from PR
      const pr = await octokit.pulls.get({
        owner: repo.owner,
        repo: repo.repo,

        pull_number: pullNumber
      })
      let body = ''
      if (pr.data.body) {
        body = pr.data.body
      }
      const description = this.getDescription(body)

      const messageClean = this.removeContentWithinTags(
        message,
        DESCRIPTION_START_TAG,
        DESCRIPTION_END_TAG
      )
      const newDescription = `${description}\n${DESCRIPTION_START_TAG}\n${messageClean}\n${DESCRIPTION_END_TAG}`
      await octokit.pulls.update({
        owner: repo.owner,
        repo: repo.repo,

        pull_number: pullNumber,
        body: newDescription
      })
    } catch (e) {
      warning(
        `Failed to get PR: ${e}, skipping adding release notes to description.`
      )
    }
  }

  private readonly reviewCommentsBuffer: Array<{
    path: string
    startLine: number
    endLine: number
    message: string
    priority?: number // 1=critical, 2=major, 3=minor, 4=info
  }> = []

  // Track user action signals for analytics
  private promptShownCount = 0
  private fixGeneratedCount = 0

  /**
   * Get analytics for user actions (for future use)
   */
  getAnalytics() {
    return {
      promptsShown: this.promptShownCount,
      fixesGenerated: this.fixGeneratedCount
    }
  }

  async bufferReviewComment(
    path: string,
    startLine: number,
    endLine: number,
    message: string,
    astValid?: boolean,
    remedy?: string,
    validationConfidence?: 'strong' | 'partial' | 'failed',
    originalCode?: string,
    canonical?: any
  ) {
    // QUALITY FILTER: Skip low-confidence comments ONLY if not critical
    // Many valid reviews (logic bugs, architecture issues) don't have remedies or AST validation
    const severityFromMsg = message.match(/(critical|major|minor|info)/i)?.[1]?.toLowerCase()
    const isCritical = severityFromMsg === 'critical' || canonical?.severity === 'critical'

    if (validationConfidence === 'failed' && !remedy && !isCritical) {
      info(`Skipping low-confidence non-critical comment for ${path}:${startLine}`)
      return
    }

    // Use canonical data if available, otherwise fall back to message parsing
    // DEBUG: Log canonical to trace severity flow
    if (canonical) {
      info(`[DEBUG] Canonical received: severity=${canonical.severity}, type=${canonical.type}, title=${canonical.title?.substring(0, 30)}`)
    }

    let severity: string = 'minor'
    let type: string = 'issue'
    let title: string = ''
    let description: string = message
    let confidence: number = 0.5

    if (canonical) {
      // STRICT: Only use canonical if it has valid severity
      const validSeverities = ['critical', 'major', 'minor', 'info']
      const canonicalSeverity = canonical.severity?.toLowerCase()?.trim()
      if (canonicalSeverity && validSeverities.includes(canonicalSeverity)) {
        severity = canonicalSeverity
      }
      // Also try to extract from message if canonical severity is missing
      else if (message) {
        const msgSeverityMatch = message.match(/(critical|major|minor|info)/i)
        if (msgSeverityMatch) {
          severity = msgSeverityMatch[1].toLowerCase()
          info(`[DEBUG] Extracted severity from message: ${severity}`)
        }
      }

      type = canonical.type || 'issue'
      title = canonical.title || ''
      description = canonical.description || message
      confidence = canonical.confidence || 0.5
    } else {
      // No canonical: try to extract from message
      if (message) {
        const msgSeverityMatch = message.match(/(critical|major|minor|info)/i)
        if (msgSeverityMatch) {
          severity = msgSeverityMatch[1].toLowerCase()
          info(`[DEBUG] No canonical, extracted severity from message: ${severity}`)
        }
      }
    }

    info(`[DEBUG] Final severity: ${severity}`)

    // Use canonical title directly, or fallback to description
    const issueTitle = title || description
    const shortDesc = description

    // PART 1: Format the fix diff - use hardcoded emoji, sanitize text
    // PART 2: Always show remedy if it exists and is not empty
    const hasValidRemedy = remedy && remedy.trim().length > 0
    const fixDiff = hasValidRemedy ? remedy : ''
    if (hasValidRemedy) {
      this.fixGeneratedCount++
    }

    // Generate issue type label from canonical type and severity
    const typeLabel = type.charAt(0).toUpperCase() + type.slice(1)
    const severityLabel = severity.charAt(0).toUpperCase() + severity.slice(1)

    // Severity emoji mapping
    const severityEmoji =
      {
        critical: '🔴',
        major: '🟠',
        minor: '🟡',
        info: '🔵'
      }[severity] || '⚠️'

    // SIMPLIFIED: Inline comments should be SHORT
    // GitHub inline review comments hate giant markdown payloads
    const sanitizedTitle = sanitizeText(issueTitle).slice(0, 200)
    const sanitizedDesc = sanitizeText(shortDesc).slice(0, 400)
    const sanitizedFixDiff = fixDiff ? sanitizeText(fixDiff).slice(0, 1000) : ''

    // Compact format for inline comments - no giant markdown blocks
    let formattedMessage = `${severityEmoji} **${severityLabel}** | ${typeLabel}

${sanitizedTitle}

${sanitizedDesc}`

    // Only add fix if it exists and is short
    if (sanitizedFixDiff && sanitizedFixDiff.length < 500) {
      formattedMessage += `\n\n**Fix:**\n\`\`\`diff\n${sanitizedFixDiff}\n\`\`\``
    }

    // Add minimal tag for identification
    formattedMessage += `\n\n<sub>🤖 PRIX AI</sub>`

    // Map severity to priority number for sorting
    const priorityMap: Record<string, number> = {
      critical: 1,
      major: 2,
      minor: 3,
      info: 4
    }

    this.reviewCommentsBuffer.push({
      path,
      startLine,
      endLine,
      message: formattedMessage,
      priority: priorityMap[severity] || 3
    })
  }

  /**
   * Submit buffered review comments to GitHub
   * CRITICAL: Maps internal buffer format to GitHub API format
   */
  async submitReviewComments(pullNumber: number): Promise<void> {
    if (this.reviewCommentsBuffer.length === 0) {
      info('No review comments to submit')
      return
    }

    // Sort by priority (critical first) and take max 20 comments
    const sortedComments = this.reviewCommentsBuffer
      .sort((a, b) => (a.priority || 3) - (b.priority || 3))
      .slice(0, 20)

    // Map to GitHub API format with proper multiline handling
    // GitHub expects: path (string), line (number), body (string)
    // For multiline: start_line + line (end line)
    const githubComments = sortedComments.map(comment => {
      const payload: any = {
        path: comment.path,
        body: comment.message.slice(0, 4000) // GitHub has 65535 char limit but be safe
      }

      // Handle multiline comments properly
      if (comment.startLine !== comment.endLine) {
        payload.start_line = comment.startLine
        payload.line = comment.endLine
      } else {
        payload.line = comment.startLine
      }

      return payload
    })

    info(`Submitting ${githubComments.length} review comments to GitHub...`)
    info('Comments payload: ' + JSON.stringify(githubComments.map(c => ({path: c.path, line: c.line, start_line: c.start_line})), null, 2))

    try {
      // Create review with all comments
      await octokit.pulls.createReview({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber,
        event: 'COMMENT',
        comments: githubComments
      })

      info(`✅ Successfully submitted ${githubComments.length} review comments`)
    } catch (error: any) {
      warning(`Failed to submit review comments: ${error.message}`)
      warning(`Error details: ${JSON.stringify(error.response?.data || error)}`)

      // Fallback: try submitting one by one using createReviewComment (NOT createReview)
      // createReviewComment adds to existing review, createReview creates NEW review each time
      if (githubComments.length > 1) {
        info('Attempting fallback: submitting comments individually...')
        for (const comment of githubComments) {
          try {
            await octokit.pulls.createReviewComment({
              owner: repo.owner,
              repo: repo.repo,
              pull_number: pullNumber,
              path: comment.path,
              line: comment.line,
              ...(comment.start_line !== undefined && { start_line: comment.start_line }),
              body: comment.body
            })
            info(`✅ Submitted comment for ${comment.path}:${comment.line}`)
          } catch (e: any) {
            warning(`Failed to submit comment for ${comment.path}:${comment.line}: ${e.message}`)
          }
        }
      }
    }

    // Clear buffer after submission
    this.reviewCommentsBuffer.length = 0
  }

  async reviewCommentReply(
    pullNumber: number,
    topLevelComment: any,
    message: string
  ) {
    const reply = `${COMMENT_GREETING}

${message}

${PRIX_FOOTER}

${COMMENT_REPLY_TAG}`
    try {
      // Post the reply to the user comment
      await octokit.pulls.createReplyForReviewComment({
        owner: repo.owner,
        repo: repo.repo,

        pull_number: pullNumber,
        body: reply,

        comment_id: topLevelComment.id
      })
    } catch (error) {
      warning(`Failed to reply to the top-level comment ${error}`)
      try {
        await octokit.pulls.createReplyForReviewComment({
          owner: repo.owner,
          repo: repo.repo,

          pull_number: pullNumber,
          body: `Could not post the reply to the top-level comment due to the following error: ${error}`,

          comment_id: topLevelComment.id
        })
      } catch (e) {
        warning(`Failed to reply to the top-level comment ${e}`)
      }
    }
    try {
      if (topLevelComment.body.includes(COMMENT_TAG)) {
        // replace COMMENT_TAG with COMMENT_REPLY_TAG in topLevelComment
        const newBody = topLevelComment.body.replace(
          COMMENT_TAG,
          COMMENT_REPLY_TAG
        )
        await octokit.pulls.updateReviewComment({
          owner: repo.owner,
          repo: repo.repo,

          comment_id: topLevelComment.id,
          body: newBody
        })
      }
    } catch (error) {
      warning(`Failed to update the top-level comment ${error}`)
    }
  }

  async getCommentsWithinRange(
    pullNumber: number,
    path: string,
    startLine: number,
    endLine: number
  ) {
    const comments = await this.listReviewComments(pullNumber)
    return comments.filter(
      (comment: any) =>
        comment.path === path &&
        comment.body !== '' &&
        ((comment.start_line !== undefined &&
          comment.start_line >= startLine &&
          comment.line <= endLine) ||
          (startLine === endLine && comment.line === endLine))
    )
  }

  async getCommentsAtRange(
    pullNumber: number,
    path: string,
    startLine: number,
    endLine: number
  ) {
    const comments = await this.listReviewComments(pullNumber)
    return comments.filter(
      (comment: any) =>
        comment.path === path &&
        comment.body !== '' &&
        ((comment.start_line !== undefined &&
          comment.start_line === startLine &&
          comment.line === endLine) ||
          (startLine === endLine && comment.line === endLine))
    )
  }

  async getCommentChainsWithinRange(
    pullNumber: number,
    path: string,
    startLine: number,
    endLine: number,
    tag = ''
  ) {
    const existingComments = await this.getCommentsWithinRange(
      pullNumber,
      path,
      startLine,
      endLine
    )
    // find all top most comments
    const topLevelComments = []
    for (const comment of existingComments) {
      if (!comment.in_reply_to_id) {
        topLevelComments.push(comment)
      }
    }

    let allChains = ''
    let chainNum = 0
    for (const topLevelComment of topLevelComments) {
      // get conversation chain
      const chain = await this.composeCommentChain(
        existingComments,
        topLevelComment
      )
      if (chain && chain.includes(tag)) {
        chainNum += 1
        allChains += `Conversation Chain ${chainNum}:
${chain}
---
`
      }
    }
    return allChains
  }

  async composeCommentChain(reviewComments: any[], topLevelComment: any) {
    const conversationChain = reviewComments
      .filter((cmt: any) => cmt.in_reply_to_id === topLevelComment.id)
      .map((cmt: any) => `${cmt.user.login}: ${cmt.body}`)

    conversationChain.unshift(
      `${topLevelComment.user.login}: ${topLevelComment.body}`
    )

    return conversationChain.join('\n---\n')
  }

  async getCommentChain(pullNumber: number, comment: any) {
    try {
      const reviewComments = await this.listReviewComments(pullNumber)
      const topLevelComment = await this.getTopLevelComment(
        reviewComments,
        comment
      )
      const chain = await this.composeCommentChain(
        reviewComments,
        topLevelComment
      )
      return {chain, topLevelComment}
    } catch (e) {
      warning(`Failed to get conversation chain: ${e}`)
      return {
        chain: '',
        topLevelComment: null
      }
    }
  }

  async getTopLevelComment(reviewComments: any[], comment: any) {
    let topLevelComment = comment

    while (topLevelComment.in_reply_to_id) {
      const parentComment = reviewComments.find(
        (cmt: any) => cmt.id === topLevelComment.in_reply_to_id
      )

      if (parentComment) {
        topLevelComment = parentComment
      } else {
        break
      }
    }

    return topLevelComment
  }

  private reviewCommentsCache: Record<number, any[]> = {}

  async listReviewComments(target: number) {
    if (this.reviewCommentsCache[target]) {
      return this.reviewCommentsCache[target]
    }

    const allComments: any[] = []
    let page = 1
    try {
      for (;;) {
        const {data: comments} = await octokit.pulls.listReviewComments({
          owner: repo.owner,
          repo: repo.repo,

          pull_number: target,
          page,

          per_page: 100
        })
        allComments.push(...comments)
        page++
        if (!comments || comments.length < 100) {
          break
        }
      }

      this.reviewCommentsCache[target] = allComments
      return allComments
    } catch (e) {
      warning(`Failed to list review comments: ${e}`)
      return allComments
    }
  }
}
