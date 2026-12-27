/**
 * Automatic PR Walkthroughs (Phase 3.6 / Roadmap §4.5)
 *
 * Generates concise, structured walkthroughs for substantial pull requests with:
 *   - Executive summary
 *   - File-by-file breakdown
 *   - Architecture & data-flow changes (Mermaid diagram for multi-layer PRs)
 *   - Breaking changes & migration requirements
 *   - Review effort estimate & recommended tests
 *   - Human-review hotspots
 *
 * Updates the SAME tracked GitHub comment per PR (via pr_walkthroughs table)
 * to eliminate duplicate comments on new commits.
 */

import {db} from '../supabase'

export interface WalkthroughFile {
  filename: string
  status?: string
  additions: number
  deletions: number
}

export interface PrWalkthrough {
  effortEstimate: 'XS' | 'S' | 'M' | 'L' | 'XL'
  substantial: boolean
  body: string
  riskFlags: string[]
}

const WALKTHROUGH_MARKER = '<!-- prix-pr-walkthrough -->'

export function buildPrWalkthrough(
  commitSha: string,
  files: WalkthroughFile[],
  prTitle?: string
): PrWalkthrough {
  const totalLines = files.reduce((s, f) => s + f.additions + f.deletions, 0)
  const substantial = files.length >= 3 || totalLines >= 60

  const effortEstimate: PrWalkthrough['effortEstimate'] =
    totalLines < 40
      ? 'XS'
      : totalLines < 150
        ? 'S'
        : totalLines < 400
          ? 'M'
          : totalLines < 900
            ? 'L'
            : 'XL'

  const riskFlags: string[] = []
  const hasMigrations = files.some(f => /migrations\/|\.sql$/i.test(f.filename))
  const hasAuth = files.some(f => /auth|session|security|middleware/i.test(f.filename))
  const hasBilling = files.some(f => /billing|checkout|razorpay|paypal|entitlement|eligibility/i.test(f.filename))
  const hasApi = files.some(f => /routes\/|\/api\/|route\.ts/i.test(f.filename))
  const hasUi = files.some(f => /components\/|app\/.*\.tsx$/i.test(f.filename))
  const hasTests = files.some(f => /\.test\.|\.spec\.|tests\//i.test(f.filename))

  if (hasMigrations) riskFlags.push('Database migration included — verify additive safety and rollback plan.')
  if (hasAuth) riskFlags.push('Authentication/authorization code touched — verify permission boundaries.')
  if (hasBilling) riskFlags.push('Billing or entitlement logic touched — verify idempotency and quota enforcement.')
  if (hasApi && !hasTests) riskFlags.push('API changes present without test file updates in this PR.')

  const fileRows = files
    .slice(0, 40)
    .map(f => `| \`${f.filename}\` | ${f.status || 'modified'} | +${f.additions} / -${f.deletions} |`)

  const layers: string[] = []
  if (hasUi) layers.push('UI["Frontend UI"]')
  if (hasApi) layers.push('API["API Routes"]')
  if (hasAuth) layers.push('AUTH["Auth / Policy"]')
  if (hasBilling) layers.push('BILL["Billing / Quotas"]')
  if (hasMigrations) layers.push('DB[("Database Schema")]')

  const mermaidLines: string[] = []
  if (layers.length >= 2) {
    mermaidLines.push('flowchart LR')
    for (let i = 0; i < layers.length - 1; i++) {
      mermaidLines.push(`  ${layers[i]} --> ${layers[i + 1]}`)
    }
  }

  const parts = [
    WALKTHROUGH_MARKER,
    `## PRIX Walkthrough · Effort: \`${effortEstimate}\` · Commit \`${commitSha.slice(0, 8)}\``,
    '',
    `**Summary:** ${prTitle ? `${prTitle} — ` : ''}Updates **${files.length}** file(s) (+${files.reduce((s, f) => s + f.additions, 0)} / -${files.reduce((s, f) => s + f.deletions, 0)} lines).`,
    riskFlags.length
      ? '\n### Requires Careful Human Review\n' + riskFlags.map(r => `- ${r}`).join('\n')
      : '',
    mermaidLines.length
      ? '\n### Data Flow / Architecture Impact\n```mermaid\n' + mermaidLines.join('\n') + '\n```'
      : '',
    '\n### Recommended Verification',
    hasMigrations ? '- Apply and rollback-test migrations on staging.' : '',
    hasApi ? '- Verify HTTP status codes, auth rejection, and response shape compatibility.' : '',
    hasUi ? '- Check loading, empty, error, and refresh states.' : '',
    '- Run `!prix verify` (or `!prix verify --full` for high-risk changes).',
    '',
    '<details>',
    `<summary>File-by-file breakdown (${files.length} files)</summary>`,
    '',
    '| File | Change | Diff |',
    '| --- | --- | --- |',
    ...fileRows,
    files.length > 40 ? `\n_Showing first 40 of ${files.length} files._` : '',
    '</details>'
  ]

  return {
    effortEstimate,
    substantial,
    riskFlags,
    body: parts.filter(p => p !== '').join('\n')
  }
}

/**
 * Publishes or updates the single tracked walkthrough comment for a pull request.
 */
export async function publishOrUpdateWalkthrough(input: {
  api: any
  owner: string
  repo: string
  repoFullName: string
  githubId: number
  installationId: number
  repositoryId: number
  prNumber: number
  commitSha: string
  prTitle?: string
  files: WalkthroughFile[]
}): Promise<{commentId: number; updated: boolean} | null> {
  const walkthrough = buildPrWalkthrough(input.commitSha, input.files, input.prTitle)
  if (!walkthrough.substantial) return null

  const existing = await db.query(
    `SELECT github_comment_id FROM public.pr_walkthroughs
     WHERE installation_id = $1 AND repository_id = $2 AND pr_number = $3`,
    [input.installationId, input.repositoryId, input.prNumber]
  )
  const priorCommentId: number | null = existing.rows[0]?.github_comment_id
    ? Number(existing.rows[0].github_comment_id)
    : null

  let commentId: number
  let updated = false
  if (priorCommentId) {
    await input.api.issues.updateComment({
      owner: input.owner,
      repo: input.repo,
      comment_id: priorCommentId,
      body: walkthrough.body
    })
    commentId = priorCommentId
    updated = true
  } else {
    const created = await input.api.issues.createComment({
      owner: input.owner,
      repo: input.repo,
      issue_number: input.prNumber,
      body: walkthrough.body
    })
    commentId = created.data.id
  }

  await db.query(
    `INSERT INTO public.pr_walkthroughs(
       installation_id, repository_id, pr_number, github_id, repo_full_name,
       commit_sha, github_comment_id, effort_estimate, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
     ON CONFLICT (installation_id, repository_id, pr_number)
     DO UPDATE SET
       commit_sha = EXCLUDED.commit_sha,
       github_comment_id = EXCLUDED.github_comment_id,
       effort_estimate = EXCLUDED.effort_estimate,
       updated_at = now()`,
    [
      input.installationId,
      input.repositoryId,
      input.prNumber,
      input.githubId,
      input.repoFullName,
      input.commitSha,
      commentId,
      walkthrough.effortEstimate
    ]
  )

  return {commentId, updated}
}
