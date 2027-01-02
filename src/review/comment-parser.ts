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
  deterministic?: boolean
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

    const deterministic =
      /\*\(deterministic check\)\*/i.test(body) ||
      /deterministic static analysis/i.test(body)

    const confidencePctMatch = body.match(/\((\d+)%\)/)
    const confidenceLabelMatch = body.match(
      /\*\*Confidence:\*\*\s*(?:[✅⚠️❌]\s*)?\*{0,2}(High|Medium|Low)\b/i
    )
    let confidence = 0.5
    if (confidencePctMatch) {
      confidence = Math.max(
        0,
        Math.min(1, parseInt(confidencePctMatch[1], 10) / 100)
      )
    } else if (confidenceLabelMatch) {
      const lbl = confidenceLabelMatch[1].toLowerCase()
      confidence = lbl === 'high' ? 0.9 : lbl === 'medium' ? 0.7 : 0.4
    } else if (deterministic) {
      confidence = 0.95
    }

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
      ...(deterministic ? {deterministic: true} : {}),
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

export interface ParsedReviewContext {
  suggestions: VerifiedSuggestion[]
  summaryContext: string
  summaryTotalFindings?: number
}

function buildCompactSummaryDigest(bodies: string[], maxChars = 800): string {
  const chunks: string[] = []
  for (const raw of bodies) {
    const cleaned = raw
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<details>[\s\S]*?<\/details>/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/```[\s\S]*?```/g, '[code]')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^>\s*/gm, '')
      .replace(/[*_`#]+/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{2,}/g, '\n')
      .trim()
    if (cleaned) chunks.push(cleaned)
  }
  const combined = chunks.join('\n').trim()
  if (combined.length <= maxChars) return combined
  return combined.slice(0, maxChars - 1).trimEnd() + '…'
}

/**
 * Fetch and parse existing PRIX review comments and compact PR summary context.
 * Summary comments are returned as lightweight read-only context hints — NOT
 * expanded into extra standalone autofix LLM calls.
 */
export async function parseExistingReviewContext(
  octokit: any,
  owner: string,
  repo: string,
  prNumber: number
): Promise<ParsedReviewContext> {
  console.log(
    `[FIX PIPELINE] Fetching existing review comments for PR #${prNumber}...`
  )

  try {
    // Fetch page 1 of review comments, issue comments, and review bodies in parallel
    const [firstPage, issueCommentsRes, reviewsRes] = await Promise.all([
      octokit.pulls.listReviewComments({
        owner,
        repo,
        pull_number: prNumber,
        per_page: 100
      }),
      octokit.issues.listComments({
        owner,
        repo,
        issue_number: prNumber,
        per_page: 100
      }),
      typeof octokit.pulls.listReviews === 'function'
        ? octokit.pulls
            .listReviews({
              owner,
              repo,
              pull_number: prNumber,
              per_page: 100
            })
            .catch(() => ({data: []}))
        : Promise.resolve({data: []})
    ])

    const reviewComments: any[] = Array.isArray(firstPage?.data) ? [...firstPage.data] : []
    if (reviewComments.length === 100) {
      for (let page = 2; page <= 3; page++) {
        const {data} = await octokit.pulls.listReviewComments({
          owner,
          repo,
          pull_number: prNumber,
          per_page: 100,
          page
        })
        if (!Array.isArray(data) || data.length === 0) break
        reviewComments.push(...data)
        if (data.length < 100) break
      }
    }

    const issueComments = issueCommentsRes?.data || []
    const reviews = Array.isArray(reviewsRes?.data) ? reviewsRes.data : []

    const suggestions: VerifiedSuggestion[] = []
    const seenKeys = new Set<string>()

    for (const comment of reviewComments) {
      if (!comment.body?.includes(COMMENT_TAG)) continue

      const parsed = parseReviewCommentBody(
        comment.body,
        comment.path,
        comment.line || comment.original_line || 1
      )
      if (parsed) {
        const key = `${parsed.filename}:${parsed.startLine}:${parsed.title.toLowerCase().slice(0, 40)}`
        seenKeys.add(key)
        suggestions.push({
          filename: parsed.filename,
          startLine: parsed.startLine,
          endLine: parsed.endLine,
          title: parsed.title,
          description: `${parsed.title}: ${parsed.description}`,
          remedy: parsed.remedy || '',
          confidence: parsed.confidence,
          severity: parsed.severity,
          ...(parsed.deterministic ? {deterministic: true} : {})
        })
      }
    }

    // Also inspect PR review summary bodies for any findings placed inside dropdown <details>
    // blocks (so High-confidence / DB-aware findings are never omitted from !prix fix ledger).
    const summaryBodies: string[] = []
    let summaryTotalFindings: number | undefined
    const dropdownRe =
      /<details>\s*<summary>(?:🔴|🟠|🟡|🔵|⚪)\s*\[([^\]]+)\]\s*<b>([^<]+)<\/b>\s*[—-]\s*<code>([^:<]+):(\d+)<\/code>\s*<\/summary>([\s\S]*?)<\/details>/g
    for (const rev of reviews) {
      const revBody = String(rev?.body || '')
      if (!revBody) continue
      const isPrixReview =
        revBody.includes(COMMENT_TAG) ||
        revBody.includes('Issues detected:') ||
        revBody.includes('PRIX')
      if (!isPrixReview) continue

      const issuesMatch = revBody.match(/Issues detected:\s*(\d+)/i)
      if (issuesMatch) {
        const parsedCount = parseInt(issuesMatch[1], 10)
        if (Number.isFinite(parsedCount) && parsedCount >= 0) {
          summaryTotalFindings = parsedCount
        }
      }
      if (/(?:summary|walkthrough|issues detected|review summary|findings)/i.test(revBody)) {
        summaryBodies.push(revBody)
      }

      dropdownRe.lastIndex = 0
      let dm: RegExpExecArray | null
      while ((dm = dropdownRe.exec(revBody)) !== null) {
        const sevRaw = dm[1].trim().toLowerCase()
        const severity: VerifiedSuggestion['severity'] =
          sevRaw === 'critical' || sevRaw === 'major' || sevRaw === 'minor' || sevRaw === 'info'
            ? sevRaw
            : 'minor'
        const title = dm[2].trim()
        const filename = dm[3].trim()
        const line = Math.max(1, parseInt(dm[4], 10) || 1)
        const innerBody = dm[5]
        const key = `${filename}:${line}:${title.toLowerCase().slice(0, 40)}`
        if (seenKeys.has(key)) continue
        const parsed = parseReviewCommentBody(innerBody, filename, line)
        const pctMatch = innerBody.match(/\((\d+)%\)/)
        const lblMatch = innerBody.match(
          /\*\*Confidence:\*\*\s*(?:[✅⚠️❌]\s*)?\*{0,2}(High|Medium|Low)\b/i
        )
        const fallbackConf = pctMatch
          ? Math.max(0, Math.min(1, parseInt(pctMatch[1], 10) / 100))
          : lblMatch
            ? lblMatch[1].toLowerCase() === 'high'
              ? 0.9
              : lblMatch[1].toLowerCase() === 'medium'
                ? 0.7
                : 0.4
            : 0.7
        const isDet =
          Boolean(parsed?.deterministic) ||
          /\*\(deterministic check\)\*/i.test(innerBody) ||
          /deterministic static analysis/i.test(innerBody)
        const plainDesc = innerBody
          .replace(/<[^>]+>/g, ' ')
          .replace(/\*\*Confidence:[\s\S]*$/i, '')
          .replace(/\s+/g, ' ')
          .trim()
        seenKeys.add(key)
        suggestions.push({
          filename,
          startLine: line,
          endLine: line,
          title,
          description: `${title}: ${parsed?.description || plainDesc || title}`,
          remedy: parsed?.remedy || '',
          confidence: parsed?.confidence ?? fallbackConf,
          severity,
          ...(isDet ? {deterministic: true} : {})
        })
      }
    }

    for (const comment of issueComments || []) {
      if (!comment.body?.includes(COMMENT_TAG)) continue
      const issuesMatch = comment.body.match(/Issues detected:\s*(\d+)/i)
      if (issuesMatch) {
        const parsedCount = parseInt(issuesMatch[1], 10)
        if (Number.isFinite(parsedCount) && parsedCount >= 0) {
          summaryTotalFindings = parsedCount
        }
      }
      if (
        /(?:summary|walkthrough|issues detected|review summary|findings)/i.test(
          comment.body
        )
      ) {
        summaryBodies.push(comment.body)
      }
      const fixBlockMatch = comment.body.match(
        /<summary>🛠 Suggested Fix<\/summary>[\s\S]*?```diff\n([\s\S]*?)\n```/
      )
      if (fixBlockMatch) {
        debug('[FIX PIPELINE] Found embedded fix in issue comment')
        summaryBodies.push(`Suggested fix hint: ${fixBlockMatch[1].trim().slice(0, 300)}`)
      }
    }

    const summaryContext = buildCompactSummaryDigest(summaryBodies, 800)

    console.log(
      `[FIX PIPELINE] Successfully parsed ${suggestions.length} fixable suggestions from review comments`
    )
    return {suggestions, summaryContext, summaryTotalFindings}
  } catch (err: any) {
    console.error(
      `[FIX PIPELINE] Failed to parse review comments: ${err.message}`
    )
    return {suggestions: [], summaryContext: ''}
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
  const ctx = await parseExistingReviewContext(octokit, owner, repo, prNumber)
  return ctx.suggestions
}
