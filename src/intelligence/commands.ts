/**
 * GitHub PR / Issue Command Handlers for Phase 3 (Repository Intelligence)
 *
 * Handles:
 *   - !prix audit [--performance|--dependencies|--database|--architecture]
 *   - !prix remember <rule>
 *   - !prix ask <question>
 *   - !prix docs [--readme|--api|--architecture|--changelog]
 */

import type {ParsedCommand} from '../command-parser'
import {authorizeUserRepo, IntelligenceAuthError, verifyCollaboratorAdminAccess, verifyCollaboratorWriteAccess} from './auth'
import {runRepositoryAudit, type AuditScope} from './audit'
import {askRepository} from './chat'
import {generateAndSaveDocsProposal, type DocsKind} from './docs'
import {MemoryValidationError, proposeMemory} from './memory'

export function parseAuditScope(args: string[]): AuditScope {
  if (args.includes('--performance')) return 'performance'
  if (args.includes('--dependencies')) return 'dependencies'
  if (args.includes('--database')) return 'database'
  if (args.includes('--architecture')) return 'architecture'
  return 'full'
}

export function parseDocsKind(args: string[]): DocsKind {
  if (args.includes('--readme')) return 'readme'
  if (args.includes('--api')) return 'api'
  if (args.includes('--architecture')) return 'architecture'
  if (args.includes('--changelog')) return 'changelog'
  return 'gaps'
}

export async function handleIntelligenceCommand(
  context: any,
  parsed: ParsedCommand
): Promise<void> {
  const {repository, issue, comment} = context.payload
  const repo = context.repo()
  const issueNumber: number = issue.number
  const commenterLogin: string = comment.user?.login || ''
  const commenterId: number = Number(comment.user?.id || 0)
  const ownerId: number = Number(repository.owner?.id || 0)
  const reply = (body: string) =>
    context.octokit.issues.createComment({...repo, issue_number: issueNumber, body})

  try {
    const featureMap: Record<string, any> = {
      audit: 'repo_audit',
      remember: 'repo_memory',
      ask: 'repo_chat',
      docs: 'auto_docs'
    }
    const ctx = await authorizeUserRepo(
      ownerId,
      repository.full_name,
      Number(repository.id),
      featureMap[parsed.command || '']
    )

    // Verify commenter permission on base repo before reading private intelligence or mutating state
    const hasWrite = await verifyCollaboratorWriteAccess(ctx.api, ctx.owner, ctx.repo, commenterLogin, commenterId)
    if (!hasWrite) {
      await reply('Write, maintain, or admin permission on this repository is required for this PRIX command.')
      return
    }

    if (parsed.command === 'audit') {
      const scope = parseAuditScope(parsed.args)
      const res = await runRepositoryAudit(ctx, {
        scope,
        actorId: commenterId,
        actorLogin: commenterLogin,
        requestId: Number(comment.id)
      })
      if (res.duplicate) {
        await reply(`An audit for this request is already recorded (ID: \`${res.auditId}\`). View it in Dashboard → Intelligence.`)
        return
      }
      if (res.cancelled) {
        await reply(`Audit \`${res.auditId}\` was cancelled.`)
        return
      }
      const s = res.summary!
      await reply(
        [
          `## PRIX Health Audit (\`${scope}\`) · Commit \`${ctx.commitSha.slice(0, 8)}\``,
          '',
          `**Status:** \`${res.status}\` · **Findings:** ${res.findingsCount} (Critical: ${s.critical}, High: ${s.high}, Medium: ${s.medium}, Low: ${s.low}, Info: ${s.info})`,
          res.diff
            ? `**Delta vs. previous:** ${res.diff.newCount} new · ${res.diff.resolvedCount} resolved · ${res.diff.unchangedCount} unchanged · ${res.diff.reopenedCount} reopened`
            : '',
          '',
          `Open **Dashboard → Intelligence** (Audit ID \`${res.auditId}\`) to filter findings, download the Markdown report, suppress items, or approve deduplicated GitHub issues.`
        ]
          .filter(Boolean)
          .join('\n')
      )
      return
    }

    if (parsed.command === 'remember') {
      const ruleText = parsed.args.join(' ').trim()
      if (!ruleText) {
        await reply('Use `!prix remember <rule>` — for example: `!prix remember All billing mutations require transactions.`')
        return
      }
      const isAdmin = await verifyCollaboratorAdminAccess(ctx.api, ctx.owner, ctx.repo, commenterLogin, commenterId)
      const saved = await proposeMemory({
        githubId: ownerId,
        installationId: ctx.installationId,
        repositoryId: ctx.repositoryId,
        repoFullName: ctx.repoFullName,
        ruleText,
        sourceKind: 'command',
        sourceRef: `comment:${comment.id}`,
        actorId: commenterId,
        actorLogin: commenterLogin,
        autoApprove: isAdmin
      })
      await reply(
        saved.status === 'approved'
          ? `Approved and stored repository memory rule (\`${saved.id.slice(0, 8)}\`): _${saved.ruleText}_`
          : `Proposed repository memory rule (\`${saved.id.slice(0, 8)}\`). A maintainer can approve or reject it in **Dashboard → Intelligence → Memory**.`
      )
      return
    }

    if (parsed.command === 'ask') {
      const question = parsed.args.join(' ').trim()
      if (!question) {
        await reply('Use `!prix ask <question>` — for example: `!prix ask How does authentication work?`')
        return
      }
      const answer = await askRepository(ctx, question)
      await reply(answer.content)
      return
    }

    if (parsed.command === 'docs') {
      const kind = parseDocsKind(parsed.args)
      const proposal = await generateAndSaveDocsProposal(ctx, kind)
      await reply(
        [
          `## PRIX Documentation Preview (\`${kind}\`)`,
          '',
          `**Target:** \`${proposal.target_path}\` · **Commit:** \`${ctx.commitSha.slice(0, 8)}\``,
          `**Summary:** ${proposal.diff_summary}`,
          '',
          `Review the preview and diff in **Dashboard → Intelligence → Docs** before approving a draft PR.`
        ].join('\n')
      )
      return
    }
  } catch (err: any) {
    if (err instanceof IntelligenceAuthError || err instanceof MemoryValidationError) {
      await reply(err.message).catch(() => {})
      return
    }
    await reply('PRIX could not complete this repository intelligence command. Check installation permissions and retry.').catch(() => {})
  }
}
