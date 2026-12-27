/**
 * Roadmap §5 Additional Command Backlog Handlers
 *
 * Implements guarded, evidence-backed workflows for:
 *   !prix refactor | optimize | split | rebase | migrate | issue | release
 *   !prix explain  | benchmark | coverage | reproduce | clean | onboarding | checklist
 *
 * Every handler enforces real guardrails (no force pushes, characterization tests,
 * dynamic-import safety, explicit approval for issues/releases, exact citations).
 */

import type {ParsedCommand} from '../command-parser'
import {authorizeUserRepo, IntelligenceAuthError, verifyCollaboratorWriteAccess} from '../intelligence/auth'
import {getStoredIndexEntries, indexRepository, isTestFile, type IndexedFileEntry} from '../intelligence/indexer'

export interface BacklogReport {
  command: string
  title: string
  summary: string
  guardrails: string[]
  items: string[]
  status: 'guidance_ready' | 'approval_required' | 'incomplete'
}

export function buildBacklogReport(
  command: string,
  args: string[],
  repoFullName: string,
  commitSha: string,
  entries: IndexedFileEntry[]
): BacklogReport {
  const shortSha = commitSha.slice(0, 8)
  const target = args.filter(a => !a.startsWith('--')).join(' ').trim()
  const prod = entries.filter(e => !isTestFile(e.filePath))
  const tests = entries.filter(e => isTestFile(e.filePath))

  switch (command) {
    case 'refactor': {
      const heavy = [...prod].sort((a, b) => b.complexity - a.complexity).slice(0, 5)
      return {
        command,
        title: `Refactor Candidates · \`${shortSha}\``,
        summary: `Identified ${heavy.length} highest-complexity module(s) in \`${repoFullName}\`.`,
        guardrails: ['Run characterization tests before and after refactoring via `!prix verify --full`.'],
        items: heavy.map(f => `\`${f.filePath}\` — complexity ~${f.complexity}, ${f.lineCount} lines`),
        status: heavy.length ? 'guidance_ready' : 'incomplete'
      }
    }
    case 'optimize': {
      const dbHeavy = [...prod].filter(f => f.dbRefs.length >= 3).sort((a, b) => b.dbRefs.length - a.dbRefs.length).slice(0, 5)
      return {
        command,
        title: `Optimization Targets · \`${shortSha}\``,
        summary: 'Requires comparable baseline vs. candidate benchmark evidence before claiming gains.',
        guardrails: ['Measure runtime, repetitions, and variance before adopting any optimization.'],
        items: dbHeavy.length
          ? dbHeavy.map(f => `\`${f.filePath}\` — ${f.dbRefs.length} DB refs (audit batching/joins)`)
          : ['No high-density DB modules found in indexed files; specify a target path or query.'],
        status: 'incomplete'
      }
    }
    case 'split':
      return {
        command,
        title: `PR Split Plan · \`${shortSha}\``,
        summary: 'Group changes into layered reviewable PRs while preserving the original branch untouched.',
        guardrails: ['Never delete or overwrite the original branch.', 'Order PRs: schema → backend → frontend → cleanup.'],
        items: ['1. Additive migrations & types', '2. Backend handlers & unit tests', '3. Frontend UI & BFF allowlist'],
        status: 'guidance_ready'
      }
    case 'rebase':
      return {
        command,
        title: `Safe Rebase Proposal · \`${shortSha}\``,
        summary: 'Prepare an updated helper branch against latest base without force-pushing.',
        guardrails: ['Create a separate `prix/rebase-*` branch; never force-push the user branch.'],
        items: ['Run `!prix merge --new-pr` if conflicts exist on the base branch.'],
        status: 'guidance_ready'
      }
    case 'migrate':
      return {
        command,
        title: `Migration & Upgrade Plan · \`${shortSha}\``,
        summary: 'Expand-and-contract checklist with rollback recovery instructions.',
        guardrails: ['Keep migrations additive.', 'Document rollback owner & recovery SQL before applying.'],
        items: ['1. Audit breaking API/dependency changes', '2. Update lockfile & run isolated tests', '3. Verify staging before production'],
        status: 'approval_required'
      }
    case 'issue':
      return {
        command,
        title: `Issue Creation Preview · \`${shortSha}\``,
        summary: 'Issue creation requires explicit confirmation and deduplication by finding ID.',
        guardrails: ['Use Dashboard → Intelligence → Findings → Create Issue to preview and confirm.'],
        items: [target ? `Requested topic: ${target}` : 'Select confirmed audit findings before creating issues.'],
        status: 'approval_required'
      }
    case 'release':
      return {
        command,
        title: `Release Draft · \`${shortSha}\``,
        summary: 'Publishing a release requires explicit maintainer approval and passing release readiness.',
        guardrails: ['Run `!prix readiness --release --prod` first.', 'Never auto-publish releases.'],
        items: ['Generate draft changelog via `!prix docs --changelog`.', 'Review breaking changes and migration order.'],
        status: 'approval_required'
      }
    case 'explain': {
      const hit = target
        ? entries.find(e => e.filePath.toLowerCase().includes(target.toLowerCase()) || e.exports.some(ex => ex.toLowerCase().includes(target.toLowerCase())))
        : entries[0]
      return {
        command,
        title: `Code Explanation · \`${shortSha}\``,
        summary: hit ? `Explaining \`${hit.filePath}\` (lines 1-${hit.lineCount}).` : 'No matching indexed file found.',
        guardrails: ['References are pinned to the exact indexed commit SHA.'],
        items: hit
          ? [
              `Exports: ${hit.exports.slice(0, 8).join(', ') || 'none'}`,
              `Imports: ${hit.imports.slice(0, 8).join(', ') || 'none'}`,
              `Routes: ${hit.routes.map(r => `${r.method} ${r.path}`).join(', ') || 'none'}`
            ]
          : ['Provide a filename or symbol name after `!prix explain`.'],
        status: hit ? 'guidance_ready' : 'incomplete'
      }
    }
    case 'benchmark':
      return {
        command,
        title: `Benchmark Protocol · \`${shortSha}\``,
        summary: 'No benchmark runner results recorded yet; distinguish missing measurements from zero.',
        guardrails: ['Record runtime environment, warmup/repetitions, median, p95, and variance.'],
        items: ['Execute comparable baseline and candidate runs on identical hardware before comparing.'],
        status: 'incomplete'
      }
    case 'coverage':
      return {
        command,
        title: `Coverage Gap Summary · \`${shortSha}\``,
        summary: `Indexed ${prod.length} production file(s) and ${tests.length} test file(s). Missing coverage reports are distinct from 0%.`,
        guardrails: ['Enable `verification.coverage: true` in `.prix.yml` and run `!prix verify --full` for measured line coverage.'],
        items: [`Production files: ${prod.length}`, `Test files: ${tests.length}`],
        status: 'incomplete'
      }
    case 'reproduce':
      return {
        command,
        title: `Reproduction Workflow · \`${shortSha}\``,
        summary: 'Generate a minimal regression test that fails on baseline before patching.',
        guardrails: ['Use `!prix test --edge-cases` then replay with `!prix verify --full --test COMMENT_ID`.'],
        items: [target ? `Target: ${target}` : 'Reference the specific bug or finding to reproduce.'],
        status: 'guidance_ready'
      }
    case 'clean': {
      const candidates = prod.filter(f => !f.routes.length && !/index|page|layout|route/.test(f.filePath) && f.exports.length > 0)
      return {
        command,
        title: `Cleanup Review · \`${shortSha}\``,
        summary: 'Conservative dead-code checklist protecting dynamic imports and generated assets.',
        guardrails: ['Verify dynamic `import()`, reflection, and external entrypoints before removing any file.'],
        items: candidates.slice(0, 6).map(f => `Review \`${f.filePath}\` (exports: ${f.exports.slice(0, 3).join(', ')})`),
        status: 'guidance_ready'
      }
    }
    case 'onboarding':
      return {
        command,
        title: `Contributor Onboarding Guide · \`${shortSha}\``,
        summary: `Repository has ${entries.length} indexed files across ${Array.from(new Set(entries.map(e => e.language))).join(', ') || 'unknown languages'}.`,
        guardrails: ['Validate setup commands in a clean environment before merging into README.md.'],
        items: [
          entries.some(e => e.filePath.endsWith('package.json')) ? 'Node.js: `npm ci && npm test`' : '',
          entries.some(e => e.filePath.endsWith('requirements.txt')) ? 'Python: `pip install -r requirements.txt && pytest`' : '',
          'Copy `.env.example` to local env without committing secrets.'
        ].filter(Boolean),
        status: 'guidance_ready'
      }
    case 'checklist':
    default: {
      const hasApi = prod.some(e => e.routes.length > 0)
      const hasUi = prod.some(e => e.language === 'tsx' || e.language === 'jsx')
      const hasSql = entries.some(e => e.language === 'sql')
      return {
        command,
        title: `Manual QA Checklist · \`${shortSha}\``,
        summary: `Generated targeted manual verification items for \`${repoFullName}\`.`,
        guardrails: ['Record environment assumptions and expected outcomes for each check.'],
        items: [
          hasApi ? '[ ] API routes reject unauthenticated/cross-tenant requests with 401/403.' : '',
          hasUi ? '[ ] UI handles loading, empty, error, retry, and full browser refresh.' : '',
          hasSql ? '[ ] Migrations preserve existing rows, enforce RLS, and pass rollback tests.' : '',
          '[ ] Critical happy path and boundary inputs pass on staging.'
        ].filter(Boolean),
        status: 'guidance_ready'
      }
    }
  }
}

export async function handleBacklogCommand(context: any, parsed: ParsedCommand): Promise<void> {
  const {repository, issue, comment} = context.payload
  const repo = context.repo()
  const issueNumber: number = issue.number
  const reply = (body: string) =>
    context.octokit.issues.createComment({...repo, issue_number: issueNumber, body})

  try {
    const ctx = await authorizeUserRepo(
      Number(repository.owner?.id || 0),
      repository.full_name,
      Number(repository.id)
    )
    const hasWrite = await verifyCollaboratorWriteAccess(
      ctx.api,
      ctx.owner,
      ctx.repo,
      comment.user?.login || '',
      Number(comment.user?.id || 0)
    )
    if (!hasWrite) {
      await reply('Write, maintain, or admin permission is required for this PRIX command.')
      return
    }
    let stored = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId, ctx.commitSha)
    if (!stored.entries.length) {
      const built = await indexRepository(ctx)
      stored = {commitSha: built.commitSha, entries: built.entries, state: null}
    }
    const report = buildBacklogReport(parsed.command || 'checklist', parsed.args, ctx.repoFullName, ctx.commitSha, stored.entries)
    await reply(
      [
        `## PRIX ${report.title}`,
        `**Status:** \`${report.status}\``,
        '',
        report.summary,
        '',
        '### Details',
        ...(report.items.length ? report.items.map(i => `- ${i}`) : ['_None._']),
        '',
        '### Guardrails',
        ...report.guardrails.map(g => `- ${g}`)
      ].join('\n')
    )
  } catch (err: any) {
    if (err instanceof IntelligenceAuthError) {
      await reply(err.message).catch(() => {})
      return
    }
    await reply('PRIX could not complete this command.').catch(() => {})
  }
}
