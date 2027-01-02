/**
 * Phase 5 GitHub Commands:
 *   - !prix heal [finding_id]
 *   - !prix implement
 *   - !prix completeness [requirement]
 */

import type {ParsedCommand} from '../command-parser'
import {authorizeUserRepo, IntelligenceAuthError, verifyCollaboratorAdminAccess, verifyCollaboratorWriteAccess} from '../intelligence/auth'
import {getStoredIndexEntries, indexRepository} from '../intelligence/indexer'
import {createAutonomousRun, getAutonomousDefaults, traceFeatureCompleteness} from './workflows'

export async function handleAutonomousCommand(context: any, parsed: ParsedCommand): Promise<void> {
  const {repository, issue, comment} = context.payload
  const repo = context.repo()
  const issueNumber: number = issue.number
  const reply = (body: string) =>
    context.octokit.issues.createComment({...repo, issue_number: issueNumber, body})

  try {
    const feature =
      parsed.command === 'implement'
        ? 'issue_implement'
        : parsed.command === 'heal'
          ? 'autonomous_heal'
          : 'feature_completeness'

    const ctx = await authorizeUserRepo(
      Number(repository.owner?.id || 0),
      repository.full_name,
      Number(repository.id),
      feature
    )
    const commenterLogin = String(comment.user?.login || '')
    const commenterId = Number(comment.user?.id || 0)
    const ownerLogin = String(repository.owner?.login || '')
    const ownerType = String(repository.owner?.type || 'User')
    const ownerId = Number(repository.owner?.id || 0)

    if (parsed.command === 'implement' || parsed.command === 'heal') {
      // Align mutating autonomous quota-consuming commands with !prix plan's owner-only policy
      const isOwner = ownerType === 'User' && commenterId > 0 && ownerId > 0
        ? commenterId === ownerId
        : Boolean(commenterLogin && ownerLogin && commenterLogin === ownerLogin)
      const isOrgAdmin =
        ownerType === 'Organization' &&
        (await verifyCollaboratorAdminAccess(ctx.api, ctx.owner, ctx.repo, commenterLogin, commenterId))
      if (!isOwner && !isOrgAdmin) {
        await reply(
          ownerType === 'Organization'
            ? 'Organization admin or maintainer permission is required for autonomous workflow commands.'
            : 'Only the repository owner can queue autonomous `!prix implement` or `!prix heal` runs.'
        )
        return
      }
    } else {
      const hasWrite = await verifyCollaboratorWriteAccess(
        ctx.api,
        ctx.owner,
        ctx.repo,
        commenterLogin,
        commenterId
      )
      if (!hasWrite) {
        await reply('Write, maintain, or admin permission is required for autonomous workflow commands.')
        return
      }
    }

    let stored = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId, ctx.commitSha)
    if (!stored.entries.length) {
      const built = await indexRepository(ctx)
      stored = {commitSha: built.commitSha, entries: built.entries, state: null}
    }

    if (parsed.command === 'completeness') {
      const requirement = parsed.args.join(' ').trim() || issue.title || 'feature'
      const traced = traceFeatureCompleteness(requirement, stored.entries)
      await reply(
        [
          `## PRIX Feature Completeness — \`${traced.status}\``,
          `**Requirement:** ${traced.requirement}`,
          '',
          '### Evidence',
          ...(traced.evidence.length ? traced.evidence.map(e => `- ${e}`) : ['_None detected._']),
          '',
          '### Gaps',
          ...(traced.gaps.length ? traced.gaps.map(g => `- ${g}`) : ['_No gaps detected._'])
        ].join('\n')
      )
      return
    }

    const kind = parsed.command === 'heal' ? 'heal' : 'implement'
    const defaults = getAutonomousDefaults(kind)
    const extraRef = parsed.args.join(' ').trim().slice(0, 60)
    const plan = {
      kind: kind as 'heal' | 'implement',
      baseSha: ctx.commitSha,
      targetRef: extraRef ? `${kind}:${issueNumber}:${extraRef}` : `${kind}:${issueNumber}`,
      summary:
        kind === 'heal'
          ? `Bounded self-healing plan for #${issueNumber} pinned to commit ${ctx.commitSha.slice(0, 8)}.`
          : `Bounded issue-to-implementation plan for #${issueNumber} pinned to commit ${ctx.commitSha.slice(0, 8)}.`,
      acceptanceCriteria: [issue.title || 'Satisfy linked issue acceptance criteria'],
      affectedFiles: stored.entries.slice(0, defaults.maxFiles).map(e => e.filePath),
      ...defaults,
      verificationSteps: ['Generate regression test', 'Run isolated build & tests', 'Open draft PR for human review']
    }
    const created = await createAutonomousRun({
      githubId: ctx.githubId,
      installationId: ctx.installationId,
      repositoryId: ctx.repositoryId,
      repoFullName: ctx.repoFullName,
      plan,
      requestId: Number(comment.id)
    })
    await reply(
      [
        `## PRIX ${kind === 'heal' ? 'Self-Healing' : 'Implementation'} Plan`,
        `**Run ID:** \`${created.run.id}\` · **Status:** \`${created.run.status}\` · **Commit:** \`${ctx.commitSha.slice(0, 8)}\``,
        `**Plan Hash:** \`${String(created.run.plan_hash).slice(0, 16)}\` · **Max iterations:** ${plan.maxIterations} · **Max files:** ${plan.maxFiles}`,
        '',
        'Approval is strictly tied to this exact commit SHA and plan hash. Approve it in **Dashboard → Autonomous Runs** to execute.'
      ].join('\n')
    )
  } catch (err: any) {
    if (err instanceof IntelligenceAuthError) {
      await reply(err.message).catch(() => {})
      return
    }
    await reply('PRIX could not complete this autonomous workflow command.').catch(() => {})
  }
}
