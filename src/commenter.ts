const info = console.log
const warning = console.warn

import {
  capGithubBody,
  splitMarkdownForGithub,
  GITHUB_SAFE_COMMENT_CHARS
} from './boundary-utils'
import {octokit} from './octokit'
import {fingerprint, trackFindings} from './follow-ups'
import type {PrixConfig} from './prix-config'
import {als} from './context'
import {
  COMMENT_GREETING,
  COMMENT_TAG,
  PRIX_FOOTER,
  COMMENT_REPLY_TAG,
  DESCRIPTION_START_TAG,
  DESCRIPTION_END_TAG,
  COMMIT_ID_START_TAG,
  COMMIT_ID_END_TAG
} from './templates'
import {
  sanitizeText,
  getContentWithinTags,
  removeContentWithinTags,
  getRawSummary,
  getShortSummary,
  getDescription,
  getReleaseNotes,
  getReviewedCommitIds,
  getReviewedCommitIdsBlock,
  addReviewedCommitId,
  getHighestReviewedCommitId,
  addInProgressStatus,
  removeInProgressStatus
} from './commenter/tags'
import {
  extractFunctionName,
  extractCodeContext,
  generateEliteAIPrompt,
  mapConfidence,
  formatValidationCompact,
  getIssueTypeLabel,
  generateMinimalDiff,
  generateCleanImpact,
  generateMasterAIPrompt
} from './commenter/formatting'

export {sanitizeText} from './commenter/tags'

export const context: any = new Proxy({} as any, {
  get(_target, prop) {
    return (als.getStore()?.probotContext as any)?.[prop]
  }
})

export const repo: any = new Proxy({} as any, {
  get(_target, prop) {
    return (als.getStore()?.repo as any)?.[prop]
  }
})

export const setCommenterContext = (_newContext: any) => {}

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

export class Commenter {
  private reviewedCommits: Set<string> = new Set()
  public strictMode = false
  config?: PrixConfig
  renames = new Map<string, string>()

  private readonly reviewCommentsBuffer: Array<{
    path: string
    startLine: number
    endLine: number
    rawDescription: string
    cleanTitle: string
    shortDescription: string
    severity: string
    type: string
    confidence: string
    message: string
    priority?: number
  }> = []

  private promptShownCount = 0
  private fixGeneratedCount = 0
  private reviewCommentsCache: Record<number, any[]> = {}
  private issueCommentsCache: Record<number, any[]> = {}

  async hasReviewedCommit(
    pullNumber: number,
    commitId: string
  ): Promise<boolean> {
    if (this.reviewedCommits.has(commitId)) {
      return true
    }
    return (await this.priorReviews(pullNumber)).includes(commitId)
  }

  async priorReviews(pullNumber: number) {
    const ids: string[] = []
    const login =
      (process.env.GITHUB_APP_NAME || 'prix-ai-automation').toLowerCase() +
      '[bot]'
    for (let page = 1; page <= 20; page++) {
      const {data} = await octokit.pulls.listReviews({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber,
        page,
        per_page: 100
      })
      for (const r of data) {
        if (
          r.user?.type === 'Bot' &&
          r.user.login.toLowerCase() === login &&
          r.commit_id &&
          r.state !== 'PENDING' &&
          r.body?.includes(COMMIT_ID_START_TAG + r.commit_id + COMMIT_ID_END_TAG)
        ) {
          ids.push(r.commit_id)
        }
      }
      if (data.length < 100) return ids
    }
    warning(
      `PR #${pullNumber}: review history exceeds 2,000 entries; using collected ${ids.length} commit IDs`
    )
    return ids
  }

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

    const hiddenTag = tag.startsWith('<!--') ? tag : `<!-- ${tag} -->`
    const body = `${COMMENT_GREETING}

${message}

${PRIX_FOOTER}

${hiddenTag}`

    if (mode === 'create') {
      await this.create(body, target)
    } else if (mode === 'replace') {
      await this.replace(body, tag, target)
    } else {
      warning(`Unknown mode: ${mode}, use "replace" instead`)
      await this.replace(body, tag, target)
    }
  }

  getContentWithinTags(content: string, startTag: string, endTag: string) {
    return getContentWithinTags(content, startTag, endTag)
  }

  removeContentWithinTags(content: string, startTag: string, endTag: string) {
    return removeContentWithinTags(content, startTag, endTag)
  }

  getRawSummary(summary: string) {
    return getRawSummary(summary)
  }

  getShortSummary(summary: string) {
    return getShortSummary(summary)
  }

  getDescription(description: string) {
    return getDescription(description)
  }

  getReleaseNotes(description: string) {
    return getReleaseNotes(description)
  }

  async updateDescription(pullNumber: number, message: string) {
    try {
      const pr = await octokit.pulls.get({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber
      })
      const body = pr.data.body || ''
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
    _message: string,
    astValid?: boolean,
    remedy?: string,
    validationConfidence?: 'strong' | 'partial' | 'failed',
    originalCode?: string,
    aiImpact?: string,
    parsedIssue?: {
      severity: string
      type: string
      title: string
      description: string
      confidence?: number
      deterministic?: boolean
    }
  ) {
    if (validationConfidence === 'failed' && !remedy) {
      info(`Skipping low-confidence comment for ${path}:${startLine}`)
      return
    }
    if (!parsedIssue) {
      warning(
        `Commenter: Skipping unparsed comment for ${path}:${startLine} - JSON parsing failed or was bypassed`
      )
      return
    }

    let level = parsedIssue.severity || 'minor'
    const type = parsedIssue.type || 'issue'
    const description = parsedIssue.description || ''
    let issueTitle = parsedIssue.title || ''

    const descLower = description.toLowerCase()
    const titleLower = issueTitle.toLowerCase()
    const isDeterministic = Boolean(parsedIssue.deterministic)

    const isMajorSecurity =
      /\b(?:bypass|vulnerability|sql\s*injection|sqli|xss|csrf|auth|unauthorized|logic\s+inversion|privilege|command\s*injection|shell\s*=\s*true|path\s*traversal|zip\s*slip|ssrf|hardcoded\s*(?:[\w-]+\s+){0,2}(?:secret|password|key|token|credential)|sk_live_|plaintext\s+secret|private\s+key|secret\s+(?:sent|exposed|leaked|passed)\s+in|key\s+prefix\s+leaks|yaml\.load|yaml\.loader|unsafe\s+deserializ|pickle\.load|arbitrary\s+code\s+execution|\beval\b|drop\s+table|without\s+(?:enabling\s+)?rls|row\s+level\s+security|security\s+definer|hmac|timing[- ]unsafe|constant[- ]time|compare_digest|timingsafeequal|idor)\b/i.test(
        descLower
      ) ||
      /\b(?:bypass|vulnerability|sql\s*injection|sqli|xss|csrf|auth|unauthorized|logic\s+inversion|privilege|command\s*injection|shell\s*=\s*true|path\s*traversal|zip\s*slip|ssrf|hardcoded\s*(?:[\w-]+\s+){0,2}(?:secret|password|key|token|credential)|sk_live_|plaintext\s+secret|private\s+key|secret\s+(?:sent|exposed|leaked|passed)\s+in|key\s+prefix\s+leaks|yaml\.load|yaml\.loader|unsafe\s+deserializ|pickle\.load|arbitrary\s+code\s+execution|\beval\b|drop\s+table|without\s+(?:enabling\s+)?rls|row\s+level\s+security|security\s+definer|hmac|timing[- ]unsafe|constant[- ]time|compare_digest|timingsafeequal|idor)\b/i.test(
        titleLower
      )
    const isRuntimeBlocker =
      /\b(?:syntax\s+error|compilation\s+error|import\s+error|cannot\s+find|nameerror|typeerror|referenceerror|unwrap\b|unsafe\s+(?:block|fn|impl|pointer)|undefined\s+behavior|panic!|segmentation\s+fault)\b/i.test(
        descLower
      ) ||
      /\b(?:memory\s+leak|unclosed\s+websocket|process\s+crash|out\s+of\s+memory|oom)\b/i.test(
        descLower
      ) ||
      /\b(?:unwrap\b|unsafe\b|undefined\s+behavior|panic!)\b/i.test(titleLower)

    // Only downgrade non-security, non-deterministic style/logging noise
    if (!isDeterministic && !isMajorSecurity && !isRuntimeBlocker && (level === 'critical' || level === 'major')) {
      const isLoggingOrStyle =
        /\b(?:log|logging|console|style|formatting|naming|comment|as keyword)\b/i.test(
          descLower
        ) ||
        /\b(?:log|logging|console|style|formatting|naming|comment|as keyword)\b/i.test(
          titleLower
        )
      const isMinorBestPractice =
        /\b(?:best practice|consider|readability|redundant|good practice)\b/i.test(
          descLower
        )
      if (isLoggingOrStyle || isMinorBestPractice) {
        level = 'minor'
      }
    }

    if (level === 'critical' && !isDeterministic && !isMajorSecurity && !isRuntimeBlocker) {
      level = 'major'
    }

    let severityEmoji = '⚠️'
    if (level === 'critical') severityEmoji = '🔴'
    else if (level === 'major') severityEmoji = '🟠'
    else if (level === 'minor') severityEmoji = '🟡'
    else if (level === 'info') severityEmoji = '🔵'

    const functionName = extractFunctionName(description, remedy)
    const codeCtx = extractCodeContext(description, remedy)

    issueTitle = issueTitle.trim()
    issueTitle = issueTitle.charAt(0).toUpperCase() + issueTitle.slice(1)

    let shortDesc = description.trim()
    shortDesc = shortDesc.charAt(0).toUpperCase() + shortDesc.slice(1)
    if (!shortDesc.endsWith('.')) shortDesc += '.'

    const confidenceLabel = mapConfidence(
      level,
      astValid,
      validationConfidence,
      parsedIssue.confidence,
      parsedIssue.deterministic
    )
    const confidencePct = parsedIssue.deterministic
      ? 100
      : typeof parsedIssue.confidence === 'number' &&
          Number.isFinite(parsedIssue.confidence)
        ? Math.round(Math.max(0, Math.min(1, parsedIssue.confidence)) * 100)
        : undefined
    const confidence =
      confidencePct !== undefined
        ? `${confidenceLabel} (${confidencePct}%)`
        : confidenceLabel
    const validationSection = formatValidationCompact(
      astValid,
      remedy,
      validationConfidence
    )
    const severityColor = (lvl: string): string => {
      if (lvl === 'critical') return '🔴 Critical'
      if (lvl === 'major') return '🟠 Major'
      if (lvl === 'minor') return '🟡 Minor'
      return '🟢 Info'
    }
    const issueTypeLabel = getIssueTypeLabel(type, level)

    const sanitizedTitle = sanitizeText(issueTitle)
    const sanitizedDesc = sanitizeText(shortDesc)
    const sanitizedConfidence = sanitizeText(confidence)

    const impactText = aiImpact
      ? aiImpact.startsWith('-')
        ? aiImpact
        : `- ${aiImpact}`
      : generateCleanImpact(type, level, {
          ...codeCtx,
          rawDescription: description
        })
    const hasSpecificImpact =
      impactText && !impactText.includes('Code quality: can be improved')

    const aiPrompt = generateEliteAIPrompt(
      path,
      functionName,
      codeCtx,
      type,
      description
    )

    const formattedMessage = `${COMMENT_GREETING}

${severityEmoji} ${issueTypeLabel} | ${severityColor(level)}

*${sanitizedTitle}*

${sanitizedDesc}

**Confidence:** ${sanitizedConfidence}

---
${
  hasSpecificImpact
    ? `
### 💡 Why this matters

${impactText}

---
`
    : ''
}
${
  remedy && originalCode
    ? `<details>
<summary>🛠 Suggested Fix</summary>

\`\`\`diff
${generateMinimalDiff(originalCode, remedy)}
\`\`\`

</details>

---
`
    : ''
}
${
  aiPrompt
    ? `
### 🤖 AI Assistant

${aiPrompt}

---
`
    : ''
}${
      validationSection
        ? `<details>
<summary>⚙️ Validation</summary>

${validationSection}

</details>

`
        : ''
    }${PRIX_FOOTER}

${COMMENT_TAG}`

    const noiseTypes = [
      'style',
      'best-practice',
      'refactor',
      'maintainability',
      'usability',
      'accessibility'
    ]
    const isNoiseType = noiseTypes.includes(type)
    if (!this.strictMode && isNoiseType) {
      info(
        `Strict mode off: skipping noise issue [${level}] ${type} - ${issueTitle}`
      )
      return
    }
    if (level === 'info' || (level === 'minor' && isNoiseType)) {
      info(`Skipping low-signal issue: [${level}] ${type} - ${issueTitle}`)
      return
    }

    const priorityMap: Record<string, number> = {
      critical: 1,
      major: 2,
      minor: 3,
      info: 4
    }

    const findingId = fingerprint(
      type,
      issueTitle,
      functionName,
      originalCode || description
    )
    this.reviewCommentsBuffer.push({
      path,
      startLine,
      endLine,
      rawDescription: description,
      cleanTitle: issueTitle,
      shortDescription: shortDesc,
      severity: level,
      type,
      confidence,
      message:
        formattedMessage +
        '\n\nFinding `' +
        findingId +
        '` · Reply with `!prix triage` to record a decision.\n<!-- prix-finding:' +
        findingId +
        ' -->',
      priority: priorityMap[level] || 3
    })
  }

  async deletePendingReview(pullNumber: number) {
    try {
      const reviews = await octokit.pulls.listReviews({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber
      })
      const pendingReview = reviews.data.find(
        (review: any) => review.state === 'PENDING'
      )
      if (pendingReview) {
        info(
          `Deleting pending review for PR #${pullNumber} id: ${pendingReview.id}`
        )
        try {
          await octokit.pulls.deletePendingReview({
            owner: repo.owner,
            repo: repo.repo,
            pull_number: pullNumber,
            review_id: pendingReview.id
          })
        } catch (e) {
          warning(`Failed to delete pending review: ${e}`)
        }
      }
    } catch (e) {
      warning(`Failed to list reviews: ${e}`)
    }
  }

  async submitReview(pullNumber: number, commitId: string, statusMsg: string) {
    if (await this.hasReviewedCommit(pullNumber, commitId)) {
      info(`Skipping duplicate review for commit ${commitId.substring(0, 7)}`)
      return
    }
    this.reviewedCommits.add(commitId)

    if (this.config && this.reviewCommentsBuffer.length) {
      const result = trackFindings(
        this.reviewCommentsBuffer,
        await this.listReviewComments(pullNumber),
        this.renames,
        this.config
      )
      this.reviewCommentsBuffer.splice(
        0,
        this.reviewCommentsBuffer.length,
        ...result.keep
      )
      statusMsg += result.summary
    }
    const masterPrompt = generateMasterAIPrompt(this.reviewCommentsBuffer)

    if (this.reviewCommentsBuffer.length === 0) {
      const bodyHeader = `${COMMENT_GREETING}

${COMMIT_ID_START_TAG}${commitId}${COMMIT_ID_END_TAG}

${statusMsg}

${masterPrompt}

${PRIX_FOOTER}`
      const safeEmptyBody = capGithubBody(bodyHeader, GITHUB_SAFE_COMMENT_CHARS)
      info(`Submitting empty review for PR #${pullNumber}`)
      try {
        await octokit.pulls.createReview({
          owner: repo.owner,
          repo: repo.repo,
          pull_number: pullNumber,
          commit_id: commitId,
          event: 'COMMENT',
          body: safeEmptyBody
        })
      } catch (e) {
        warning(`Failed to submit empty review: ${e}`)
      }
      return
    }

    await this.deletePendingReview(pullNumber)

    const highConfidenceComments = this.reviewCommentsBuffer.filter(c =>
      c.confidence.startsWith('High')
    )
    const lowMediumConfidenceComments = this.reviewCommentsBuffer.filter(
      c => !c.confidence.startsWith('High')
    )

    highConfidenceComments.sort((a, b) => (a.priority || 3) - (b.priority || 3))
    lowMediumConfidenceComments.sort(
      (a, b) => (a.priority || 3) - (b.priority || 3)
    )

    const pushableComments = highConfidenceComments.map(comment =>
      this.generateCommentData(comment)
    )
    const validComments = pushableComments.filter(
      c => typeof c.line === 'number' && c.line > 0
    )
    const skippedCount = pushableComments.length - validComments.length
    if (skippedCount > 0) {
      warning(
        `Filtered out ${skippedCount}/${pushableComments.length} high confidence comments with invalid line numbers before review creation`
      )
    }

    // Single source of truth: align the summary header issue count and severity
    // breakdown with the final post-mapping, post-dedup comments buffer.
    let enrichedStatus = statusMsg
    if (this.reviewCommentsBuffer.length > 0) {
      const finalCounts: Record<string, number> = {
        critical: 0,
        major: 0,
        minor: 0,
        info: 0
      }
      for (const item of this.reviewCommentsBuffer) {
        const key = (item.severity || 'minor').toLowerCase()
        if (key in finalCounts) finalCounts[key]++
        else finalCounts.minor++
      }
      const finalBreakdown = (['critical', 'major', 'minor', 'info'] as const)
        .filter(level => finalCounts[level] > 0)
        .map(level => `${finalCounts[level]} ${level}`)
        .join(' · ')
      enrichedStatus = enrichedStatus.replace(
        /### ⚠️ Issues detected: \d+/,
        `### ⚠️ Issues detected: ${this.reviewCommentsBuffer.length}`
      )
      enrichedStatus = enrichedStatus.replace(
        /- Severity breakdown: [^\n]+/,
        `- Severity breakdown: ${finalBreakdown || 'unclassified'}`
      )
    }
    if (lowMediumConfidenceComments.length > 0) {
      const lowConfidenceItems = lowMediumConfidenceComments
        .map(c => {
          const severityEmoji =
            {
              critical: '🔴',
              major: '🟠',
              minor: '🟡',
              info: '🔵'
            }[c.severity] || '⚪'
          const severityLabel =
            {
              critical: 'Critical',
              major: 'Major',
              minor: 'Minor',
              info: 'Info'
            }[c.severity] ||
            c.severity.charAt(0).toUpperCase() + c.severity.slice(1)

          const cleanMessage = c.message
            .replace(COMMENT_GREETING, '')
            .replace(PRIX_FOOTER, '')
            .replace(COMMENT_TAG, '')
            .trim()

          return `<details>
<summary>${severityEmoji} [${severityLabel}] <b>${c.cleanTitle}</b> — <code>${c.path}:${c.startLine}</code></summary>

${cleanMessage}

</details>`
        })
        .join('\n\n')

      const hasHighInsideDropdown = lowMediumConfidenceComments.some(c =>
        c.confidence.startsWith('High')
      )
      const dropdownTitle = hasHighInsideDropdown
        ? `📋 Additional Review Issues (${lowMediumConfidenceComments.length} detected)`
        : `📋 Additional Low/Medium Confidence Issues (${lowMediumConfidenceComments.length} detected)`

      enrichedStatus += `

<details>
<summary>${dropdownTitle}</summary>

${lowConfidenceItems}

</details>`

      info(
        `Filtered ${lowMediumConfidenceComments.length} low/medium confidence issues into PR review summary dropdown`
      )
    }

    const rawBodyHeader = `${COMMENT_GREETING}

${COMMIT_ID_START_TAG}${commitId}${COMMIT_ID_END_TAG}

${enrichedStatus}

${masterPrompt}

${PRIX_FOOTER}`
    const safeBodyHeader = capGithubBody(
      rawBodyHeader,
      GITHUB_SAFE_COMMENT_CHARS
    )

    // Batch inline comments in chunks of 30 so large PR reviews don't fail or time out
    const REVIEW_COMMENT_BATCH_SIZE = 30
    const firstBatch = validComments.slice(0, REVIEW_COMMENT_BATCH_SIZE)
    const remainingBatches: typeof validComments[] = []
    for (
      let i = REVIEW_COMMENT_BATCH_SIZE;
      i < validComments.length;
      i += REVIEW_COMMENT_BATCH_SIZE
    ) {
      remainingBatches.push(
        validComments.slice(i, i + REVIEW_COMMENT_BATCH_SIZE)
      )
    }

    try {
      const review = await octokit.pulls.createReview({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber,
        commit_id: commitId,
        comments: firstBatch
      })
      info(
        `Submitting review for PR #${pullNumber}, inline comments: ${firstBatch.length}/${validComments.length}, review id: ${review.data.id}`
      )
      await octokit.pulls.submitReview({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber,
        review_id: review.data.id,
        event: 'COMMENT',
        body: safeBodyHeader
      })

      for (const batch of remainingBatches) {
        try {
          const extra = await octokit.pulls.createReview({
            owner: repo.owner,
            repo: repo.repo,
            pull_number: pullNumber,
            commit_id: commitId,
            comments: batch
          })
          await octokit.pulls.submitReview({
            owner: repo.owner,
            repo: repo.repo,
            pull_number: pullNumber,
            review_id: extra.data.id,
            event: 'COMMENT',
            body: `Continuation of review findings for PR #${pullNumber} (${batch.length} comment(s)).`
          })
        } catch (batchErr) {
          warning(
            `Failed to submit batched review comments (${batch.length}): ${batchErr}. Falling back individually.`
          )
          for (const comment of batch) {
            try {
              await octokit.pulls.createReviewComment({
                owner: repo.owner,
                repo: repo.repo,
                pull_number: pullNumber,
                commit_id: commitId,
                ...comment
              })
            } catch (ee) {
              warning(`Failed to create review comment: ${ee}`)
            }
            await new Promise(resolve => setTimeout(resolve, 250))
          }
        }
      }
    } catch (e) {
      warning(
        `Failed to create review: ${e}. Falling back to individual comments.`
      )
      await this.deletePendingReview(pullNumber)
      let commentCounter = 0
      for (const comment of validComments) {
        info(
          `Creating new review comment for ${comment.path}:${comment.line ?? '?'} start_line=${comment.start_line ?? '?'}`
        )
        const commentData: any = {
          owner: repo.owner,
          repo: repo.repo,
          pull_number: pullNumber,
          commit_id: commitId,
          ...comment
        }
        try {
          await octokit.pulls.createReviewComment(commentData)
        } catch (ee) {
          warning(`Failed to create review comment: ${ee}`)
        }
        commentCounter++
        info(`Comment ${commentCounter}/${validComments.length} posted`)
        if (commentCounter < validComments.length) {
          await new Promise(resolve => setTimeout(resolve, 250))
        }
      }
      try {
        await octokit.pulls.createReview({
          owner: repo.owner,
          repo: repo.repo,
          pull_number: pullNumber,
          commit_id: commitId,
          event: 'COMMENT',
          body: safeBodyHeader
        })
        info(`Posted summary comment after fallback for PR #${pullNumber}`)
      } catch (ee) {
        warning(`Failed to post summary comment after fallback: ${ee}`)
      }
    }
  }

  private generateCommentData(comment: any) {
    const commentData: any = {
      path: comment.path,
      body: comment.message,
      line: comment.endLine
    }
    if (comment.startLine !== comment.endLine) {
      commentData.start_line = comment.startLine
      commentData.start_side = 'RIGHT'
    }
    return commentData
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
    const topLevelComments = existingComments.filter(
      (comment: any) => !comment.in_reply_to_id
    )

    let allChains = ''
    let chainNum = 0
    for (const topLevelComment of topLevelComments) {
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
      return {chain: '', topLevelComment: null}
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
        if (!comments || comments.length < 100) break
      }
      this.reviewCommentsCache[target] = allComments
      return allComments
    } catch (e) {
      warning(`Failed to list review comments: ${e}`)
      return allComments
    }
  }

  async create(body: string, target: number) {
    try {
      const parts = splitMarkdownForGithub(body, GITHUB_SAFE_COMMENT_CHARS)
      for (let i = 0; i < parts.length; i++) {
        const chunkBody =
          parts.length > 1
            ? `${parts[i]}\n\n_(Part ${i + 1}/${parts.length})_`
            : parts[i]
        const response = await octokit.issues.createComment({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: target,
          body: chunkBody
        })
        if (this.issueCommentsCache[target]) {
          this.issueCommentsCache[target].push(response.data)
        } else {
          this.issueCommentsCache[target] = [response.data]
        }
      }
    } catch (e) {
      warning(`Failed to create comment: ${e}`)
    }
  }

  async replace(body: string, tag: string, target: number) {
    try {
      const safeBody = capGithubBody(body, GITHUB_SAFE_COMMENT_CHARS)
      const cmt = await this.findCommentWithTag(tag, target)
      if (cmt) {
        await octokit.issues.updateComment({
          owner: repo.owner,
          repo: repo.repo,
          comment_id: cmt.id,
          body: safeBody
        })
      } else {
        await this.create(body, target)
      }
    } catch (e) {
      warning(`Failed to replace comment: ${e}`)
    }
  }

  async findCommentWithTag(tag: string, target: number) {
    try {
      const comments = await this.listComments(target)
      const botLogin =
        (process.env.GITHUB_APP_NAME || 'prix-ai-automation').toLowerCase() +
        '[bot]'
      for (const cmt of comments) {
        if (
          cmt.user?.type === 'Bot' &&
          cmt.user.login?.toLowerCase() === botLogin &&
          cmt.body &&
          cmt.body.includes(tag)
        ) {
          return cmt
        }
      }
      return null
    } catch (e: unknown) {
      warning(`Failed to find comment with tag: ${e}`)
      return null
    }
  }

  async listComments(target: number) {
    if (this.issueCommentsCache[target]) {
      return this.issueCommentsCache[target]
    }
    const allComments: any[] = []
    let page = 1
    try {
      for (;;) {
        const {data: comments} = await octokit.issues.listComments({
          owner: repo.owner,
          repo: repo.repo,
          issue_number: target,
          page,
          per_page: 100
        })
        allComments.push(...comments)
        page++
        if (!comments || comments.length < 100) break
      }
      this.issueCommentsCache[target] = allComments
      return allComments
    } catch (e: any) {
      warning(`Failed to list comments: ${e}`)
      return allComments
    }
  }

  getReviewedCommitIds(commentBody: string): string[] {
    return getReviewedCommitIds(commentBody)
  }

  getReviewedCommitIdsBlock(commentBody: string): string {
    return getReviewedCommitIdsBlock(commentBody)
  }

  addReviewedCommitId(commentBody: string, commitId: string): string {
    return addReviewedCommitId(commentBody, commitId)
  }

  getHighestReviewedCommitId(
    commitIds: string[],
    reviewedCommitIds: string[]
  ): string {
    return getHighestReviewedCommitId(commitIds, reviewedCommitIds)
  }

  async getAllCommitIds(): Promise<string[]> {
    const allCommits: string[] = []
    let page = 1
    let commits
    if (context && context.payload && context.payload.pull_request != null) {
      do {
        commits = await octokit.pulls.listCommits({
          owner: repo.owner,
          repo: repo.repo,
          pull_number: context.payload.pull_request.number,
          per_page: 100,
          page
        })
        allCommits.push(
          ...commits.data.map((commit: {sha: string}) => commit.sha)
        )
        page++
      } while (commits.data.length === 100 && page <= 10)
    }
    return allCommits
  }

  addInProgressStatus(commentBody: string, statusMsg: string): string {
    return addInProgressStatus(commentBody, statusMsg)
  }

  removeInProgressStatus(commentBody: string): string {
    return removeInProgressStatus(commentBody)
  }
}
