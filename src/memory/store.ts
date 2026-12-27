/**
 * PRIX Persistent Review Memory Store (Legacy — Superseded)
 *
 * @deprecated Superseded on staging by tenant-isolated `src/intelligence/memory.ts`
 * (backed by `public.repo_memories` in migration `20261227120000`).
 * This module targets `review_issues` / `repo_learned_rules` from optional `001_prix_memory.sql`,
 * which is NOT applied on staging (`ctgazscenupzczoyypsv`). Currently has zero active callers.
 */

import {db} from '../supabase'

export type StoredIssueStatus = 'open' | 'fixed' | 'dismissed'

export interface StoredReviewIssue {
  id?: number
  repoFullName: string
  prNumber: number
  githubCommentId?: number
  filePath: string
  startLine: number
  endLine: number
  severity: string
  issueType: string
  title: string
  description: string
  suggestedFix?: string
  judgeScore?: number
  modelUsed?: string
  status?: StoredIssueStatus
}

export interface LearnedRepoRule {
  id?: number
  repoFullName: string
  ruleText: string
  sourceKind: 'reaction' | 'reply' | 'manual'
  sourceIssueId?: number
  hitCount?: number
  active?: boolean
}

function isDatabaseConfigured(): boolean {
  return process.env.PRIX_REVIEW_MEMORY_ENABLED === 'true' && Boolean(process.env.DATABASE_URL?.trim())
}

/**
 * Normalize a dismissal reply/title into a concise, reusable learned rule line.
 */
export function buildLearnedRuleText(
  issueTitle: string,
  filePath: string,
  developerReply?: string
): string {
  const dirMatch = filePath.replace(/\\/g, '/').match(/^(.*\/)[^/]+$/)
  const scope = dirMatch ? `in \`${dirMatch[1]}**\`` : `in \`${filePath}\``
  const cleanedReply = developerReply
    ? developerReply.replace(/\s+/g, ' ').trim().slice(0, 140)
    : ''
  if (cleanedReply) {
    return `Avoid flagging "${issueTitle.slice(0, 70)}" ${scope} — team note: ${cleanedReply}`
  }
  return `Avoid low-signal "${issueTitle.slice(0, 80)}" comments ${scope} (previously dismissed).`
}

/**
 * Format active learned rules into a compact prompt block.
 */
export function formatLearnedRulesForPrompt(rules: LearnedRepoRule[]): string {
  if (rules.length === 0) return ''
  const lines = rules.slice(0, 15).map(r => `- ${r.ruleText}`)
  return `Learned Repo Preferences (from prior PR feedback):\n${lines.join('\n')}`
}

export async function saveReviewIssue(issue: StoredReviewIssue): Promise<number | null> {
  if (!isDatabaseConfigured()) return null
  try {
    const res = await db.query(
      `INSERT INTO review_issues (
        repo_full_name, pr_number, github_comment_id, file_path,
        start_line, end_line, severity, issue_type, title,
        description, suggested_fix, judge_score, model_used, status
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      RETURNING id`,
      [
        issue.repoFullName,
        issue.prNumber,
        issue.githubCommentId ?? null,
        issue.filePath,
        issue.startLine,
        issue.endLine,
        issue.severity,
        issue.issueType,
        issue.title,
        issue.description,
        issue.suggestedFix ?? null,
        issue.judgeScore ?? null,
        issue.modelUsed ?? null,
        issue.status ?? 'open'
      ]
    )
    return res.rows[0]?.id ?? null
  } catch {
    return null
  }
}

export async function getOpenIssuesForPR(
  repoFullName: string,
  prNumber: number
): Promise<StoredReviewIssue[]> {
  if (!isDatabaseConfigured()) return []
  try {
    const res = await db.query(
      `SELECT id, repo_full_name, pr_number, github_comment_id, file_path,
              start_line, end_line, severity, issue_type, title,
              description, suggested_fix, judge_score, model_used, status
       FROM review_issues
       WHERE repo_full_name = $1 AND pr_number = $2 AND status = 'open'
       ORDER BY start_line ASC`,
      [repoFullName, prNumber]
    )
    return res.rows.map((row: any) => ({
      id: row.id,
      repoFullName: row.repo_full_name,
      prNumber: row.pr_number,
      githubCommentId: row.github_comment_id ?? undefined,
      filePath: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
      severity: row.severity,
      issueType: row.issue_type,
      title: row.title,
      description: row.description,
      suggestedFix: row.suggested_fix ?? undefined,
      judgeScore: row.judge_score ? Number(row.judge_score) : undefined,
      modelUsed: row.model_used ?? undefined,
      status: row.status
    }))
  } catch {
    return []
  }
}

export async function markIssueStatus(
  githubCommentId: number,
  status: StoredIssueStatus,
  dismissReason?: string
): Promise<boolean> {
  if (!isDatabaseConfigured()) return false
  try {
    const res = await db.query(
      `UPDATE review_issues
       SET status = $2, dismiss_reason = $3, updated_at = NOW()
       WHERE github_comment_id = $1`,
      [githubCommentId, status, dismissReason ?? null]
    )
    return (res.rowCount ?? 0) > 0
  } catch {
    return false
  }
}

export async function recordLearnedRule(rule: LearnedRepoRule): Promise<boolean> {
  if (!isDatabaseConfigured()) return false
  try {
    await db.query(
      `INSERT INTO repo_learned_rules (
        repo_full_name, rule_text, source_kind, source_issue_id
      ) VALUES ($1, $2, $3, $4)
      ON CONFLICT (repo_full_name, rule_text)
      DO UPDATE SET hit_count = repo_learned_rules.hit_count + 1, updated_at = NOW()`,
      [rule.repoFullName, rule.ruleText, rule.sourceKind, rule.sourceIssueId ?? null]
    )
    return true
  } catch {
    return false
  }
}

export async function getActiveLearnedRules(
  repoFullName: string,
  limit: number = 15
): Promise<LearnedRepoRule[]> {
  if (!isDatabaseConfigured()) return []
  try {
    const res = await db.query(
      `SELECT id, repo_full_name, rule_text, source_kind, source_issue_id, hit_count, active
       FROM repo_learned_rules
       WHERE repo_full_name = $1 AND active = TRUE
       ORDER BY hit_count DESC, updated_at DESC
       LIMIT $2`,
      [repoFullName, limit]
    )
    return res.rows.map((row: any) => ({
      id: row.id,
      repoFullName: row.repo_full_name,
      ruleText: row.rule_text,
      sourceKind: row.source_kind,
      sourceIssueId: row.source_issue_id ?? undefined,
      hitCount: row.hit_count,
      active: row.active
    }))
  } catch {
    return []
  }
}
