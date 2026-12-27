import type {MergeResolutionResult, ResolvedFileSummary, TargetMode} from './types'

export function formatResolutionSummary(result: MergeResolutionResult, prNumber: number): string {
  if (result.status === 'completed' && result.resolutionPrUrl) {
    const targetDesc =
      result.targetMode === 'head_branch'
        ? `into this PR's branch (\`${result.targetBranch}\`) — merge it to make PR #${prNumber} conflict-free while keeping all discussion & checks here.`
        : `into \`${result.targetBranch}\` as a conflict-free replacement for PR #${prNumber}.`

    const hasWarnings = result.files.some(
      f => f.lowestConfidence !== 'high' || f.sensitive
    )

    const rows = result.files.map(f => {
      const flag = f.sensitive ? ' ⚠️' : ''
      const strats = Array.from(new Set(f.strategies)).join(', ')
      const note = f.notes[0]?.replace(/\|/g, '\\|').slice(0, 120) || 'Merged cleanly'
      return `| \`${f.file}\`${flag} | ${f.hunks} | \`${strats}\` | ${f.lowestConfidence} | ${note} |`
    })

    const warningBanner = hasWarnings
      ? `\n> [!WARNING]\n> Please review carefully before merging — one or more files had **medium/low confidence** resolutions or touch sensitive paths (auth, billing, schema, CI, or env).\n`
      : ''

    return [
      `✅ **Conflict-free resolution PR created:** ${result.resolutionPrUrl}`,
      'Use `!prix verify` on the resolution PR to check both revisions (Pro or higher, one operation).',
      ``,
      `Opened **#${result.resolutionPrNumber}** (\`${result.resolutionBranch}\`) ${targetDesc}`,
      warningBanner,
      `| File | Hunks | Strategy | Confidence | Summary |`,
      `| :--- | :---: | :--- | :---: | :--- |`,
      ...rows,
      ``,
      `*No existing branch was overwritten or force-pushed. Run CI checks before merging.*`
    ]
      .filter(line => line !== undefined)
      .join('\n')
  }

  if (result.status === 'needs_manual') {
    const blockedLines = (result.blockedFiles || []).map(
      b => `- \`${b.file}\` — ${b.reason}`
    )
    return [
      `⚠️ **Manual conflict resolution needed**`,
      ``,
      result.error || 'PRIX stopped without pushing because one or more conflicts need human review.',
      blockedLines.length > 0 ? `\n${blockedLines.join('\n')}` : '',
      ``,
      `*Your branches were left untouched.*`
    ]
      .filter(Boolean)
      .join('\n')
  }

  return `❌ **Merge conflict resolution failed**\n\n${result.error || 'Unexpected error while resolving conflicts.'}\n\n*Your branches were left untouched.*`
}

export async function createResolutionPullRequest(opts: {
  octokit: any
  owner: string
  repo: string
  prNumber: number
  prTitleSource: string
  baseRef: string
  headRef: string
  targetMode: TargetMode
  targetBranch: string
  resolutionBranch: string
  resolvedSummaries: ResolvedFileSummary[]
}): Promise<MergeResolutionResult> {
  const prTitle =
    opts.targetMode === 'head_branch'
      ? `[PRIX Merge] Resolve conflicts with ${opts.baseRef} for #${opts.prNumber}`
      : `[PRIX Merge] Conflict-free PR for #${opts.prNumber}: ${opts.prTitleSource}`.slice(0, 240)

  const prBody = [
    opts.targetMode === 'head_branch'
      ? `Resolves merge conflicts between \`${opts.baseRef}\` and \`${opts.headRef}\` for #${opts.prNumber}.\n\nMerge this helper PR to make #${opts.prNumber} conflict-free while preserving its review history and checks.`
      : `Conflict-free replacement PR for #${opts.prNumber} with \`${opts.baseRef}\` merged cleanly.\n\nReview carefully, run CI checks, and close #${opts.prNumber} after merging.`,
    '',
    `### Resolved Files`,
    `| File | Hunks | Strategy | Confidence | Summary |`,
    `| :--- | :---: | :--- | :---: | :--- |`,
    ...opts.resolvedSummaries.map(f => {
      const flag = f.sensitive ? ' ⚠️' : ''
      const note = f.notes[0]?.replace(/\|/g, '\\|').slice(0, 120) || 'Merged cleanly'
      return `| \`${f.file}\`${flag} | ${f.hunks} | \`${Array.from(new Set(f.strategies)).join(', ')}\` | ${f.lowestConfidence} | ${note} |`
    })
  ].join('\n')

  const createdPr = await opts.octokit.pulls.create({
    owner: opts.owner,
    repo: opts.repo,
    title: prTitle,
    head: opts.resolutionBranch,
    base: opts.targetBranch,
    body: prBody
  })

  return {
    status: 'completed',
    targetMode: opts.targetMode,
    targetBranch: opts.targetBranch,
    resolutionBranch: opts.resolutionBranch,
    files: opts.resolvedSummaries,
    resolutionPrNumber: createdPr.data.number,
    resolutionPrUrl: createdPr.data.html_url
  }
}
