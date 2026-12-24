/**
 * PRIX Review Comment Parser
 *
 * Parses existing PRIX GitHub PR review comments so `!prix fix` operates on
 * the exact issues that were previously posted to GitHub.
 */

import {COMMENT_TAG} from '../templates'
import type {VerifiedSuggestion} from '../review'

const debug: (...args: any[]) => void =
  process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => {}

export interface ParsedReviewComment {
  filename: string
  startLine: number
  endLine: number
  title: string
  description: string
  severity: 'critical' | 'major' | 'minor' | 'info'
  confidence: number
  remedy?: string
}

/**
 * Parse a single review comment body to extract issue metadata.
 */
export function parseReviewCommentBody(
  body: string,
  path: string,
  line: number
): ParsedReviewComment | null {
  try {
    debug(`[FIX PIPELINE DEBUG] Parsing comment body for ${path}:${line}`)

    const severityMatch = body.match(/^(🔴|🟠|🟡|🔵)/m)
    const severity: 'critical' | 'major' | 'minor' | 'info' = severityMatch
      ? {
          '🔴': 'critical' as const,
          '🟠': 'major' as const,
          '🟡': 'minor' as const,
          '🔵': 'info' as const
        }[severityMatch[1]] || 'minor'
      : 'minor'

    const titleMatch = body.match(/\*\*?([^*\n]+)\*\*?/)
    const title = titleMatch ? titleMatch[1].trim() : 'Unknown Issue'

    let description = ''
    const descMatch1 = body.match(
      /\*[^*]+\*\n\n([\s\S]*?)(?=\n\n\*\*Confidence:|### 🤖 AI Assistant|<details)/
    )
    if (descMatch1) {
      description = descMatch1[1].trim()
    } else {
      const descMatch2 = body.match(
        /[🔴🟠🟡🔵] [^\n]+\n\n([\s\S]*?)(?=\n\n\*\*Confidence:|### 🤖 AI Assistant|<details)/
      )
      if (descMatch2) {
        description = descMatch2[1].trim()
      }
    }

    const confidenceMatch = body.match(/\((\d+)%\)/)
    const confidence = confidenceMatch
      ? parseInt(confidenceMatch[1], 10) / 100
      : 0.5

    let remedy: string | undefined
    const fixBlockMatch = body.match(
      /<summary>🛠 Suggested Fix<\/summary>[\s\S]*?```diff\n([\s\S]*?)\n```/
    )
    if (fixBlockMatch) {
      remedy = fixBlockMatch[1].trim()
    } else {
      const simpleFixMatch = body.match(/```diff\n([\s\S]*?)\n```/)
      if (simpleFixMatch) {
        remedy = simpleFixMatch[1].trim()
      }
    }

    if (!description && !remedy) {
      return null
    }

    return {
      filename: path,
      startLine: line,
      endLine: line,
      title,
      description,
      severity,
      confidence,
      remedy
    }
  } catch (err) {
    console.warn(
      `[FIX PIPELINE] Failed to parse comment body for ${path}:${line}:`,
      err
    )
    return null
  }
}

/**
 * Fetch and parse existing PRIX review comments on a pull request.
 */
export async function parseExistingReviewComments(
  octokit: any,
  owner: string,
  repo: string,
  prNumber: number
): Promise<VerifiedSuggestion[]> {
  console.log(
    `[FIX PIPELINE] Fetching existing review comments for PR #${prNumber}...`
  )

  try {
    const {data: reviewComments} = await octokit.pulls.listReviewComments({
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100
    })

    const {data: issueComments} = await octokit.issues.listComments({
      owner,
      repo,
      issue_number: prNumber,
      per_page: 100
    })

    const suggestions: VerifiedSuggestion[] = []

    for (const comment of reviewComments) {
      if (!comment.body?.includes(COMMENT_TAG)) continue

      const parsed = parseReviewCommentBody(
        comment.body,
        comment.path,
        comment.line || 1
      )
      if (parsed) {
        suggestions.push({
          filename: parsed.filename,
          startLine: parsed.startLine,
          endLine: parsed.endLine,
          description: `${parsed.title}: ${parsed.description}`,
          remedy: parsed.remedy || '',
          confidence: parsed.confidence,
          severity: parsed.severity
        })
      }
    }

    for (const comment of issueComments) {
      if (!comment.body?.includes(COMMENT_TAG)) continue
      const fixBlockMatch = comment.body.match(
        /<summary>🛠 Suggested Fix<\/summary>[\s\S]*?```diff\n([\s\S]*?)\n```/
      )
      if (fixBlockMatch) {
        debug('[FIX PIPELINE] Found embedded fix in issue comment')
      }
    }

    console.log(
      `[FIX PIPELINE] Successfully parsed ${suggestions.length} fixable suggestions from review comments`
    )
    return suggestions
  } catch (err: any) {
    console.error(
      `[FIX PIPELINE] Failed to parse review comments: ${err.message}`
    )
    return []
  }
}
