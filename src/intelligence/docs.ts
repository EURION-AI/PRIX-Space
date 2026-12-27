/**
 * Automatic Documentation Generator (Phase 3.5 / Roadmap §4.4)
 *
 * Supports `!prix docs [--readme|--api|--architecture|--changelog]` and dashboard previews.
 * Detects documentation gaps and stale docs, never copies secrets (uses safe placeholders),
 * preserves manually maintained sections via managed markers, and opens draft PRs only
 * after explicit approval on a separate branch with base SHA revalidation.
 */

import {createHash} from 'node:crypto'
import {db} from '../supabase'
import type {AuthorizedRepoContext} from './auth'
import {getStoredIndexEntries, indexRepository, type IndexedFileEntry} from './indexer'

export type DocsKind = 'gaps' | 'readme' | 'api' | 'architecture' | 'changelog'

export const MANAGED_START = '<!-- prix:managed:start -->'
export const MANAGED_END = '<!-- prix:managed:end -->'

/**
 * Merges generated content into an existing markdown file while preserving manual sections.
 */
export function mergeManagedDoc(existing: string | null, generated: string): string {
  const block = `${MANAGED_START}\n${generated.trim()}\n${MANAGED_END}`
  if (!existing || !existing.trim()) return block + '\n'
  const startIdx = existing.indexOf(MANAGED_START)
  const endIdx = existing.indexOf(MANAGED_END)
  if (startIdx >= 0 && endIdx > startIdx) {
    return (
      existing.slice(0, startIdx) +
      block +
      existing.slice(endIdx + MANAGED_END.length)
    )
  }
  return existing.trimEnd() + '\n\n' + block + '\n'
}

export function detectDocsGaps(entries: IndexedFileEntry[]): {
  targetPath: string
  contentMd: string
  staleDocs: string[]
  diffSummary: string
} {
  const hasReadme = entries.some(e => /^readme\.md$/i.test(e.filePath))
  const hasDocs = entries.some(e => e.filePath.startsWith('docs/') && e.language === 'markdown')
  const routes = entries.flatMap(e => e.routes.map(r => ({...r, file: e.filePath})))
  const tables = Array.from(new Set(entries.flatMap(e => e.dbRefs.map(d => d.table))))
  const staleDocs: string[] = []
  const gaps: string[] = []

  if (!hasReadme) gaps.push('Missing root `README.md` with setup and usage instructions.')
  if (!hasDocs) gaps.push('No `docs/` markdown documentation directory detected.')
  if (routes.length > 0 && !entries.some(e => /api\.md|openapi/i.test(e.filePath))) {
    gaps.push(`${routes.length} API route(s) found without dedicated API/OpenAPI documentation.`)
    staleDocs.push('API reference missing')
  }
  if (tables.length > 0 && !entries.some(e => /schema|database|architecture/i.test(e.filePath) && e.language === 'markdown')) {
    gaps.push(`${tables.length} database table reference(s) found without architecture/schema docs.`)
    staleDocs.push('Architecture/schema overview missing')
  }

  const lines = [
    '# Documentation Gap Analysis',
    '',
    gaps.length ? gaps.map(g => `- ${g}`).join('\n') : '- No major documentation gaps detected.',
    '',
    '## Summary',
    `- Indexed modules: ${entries.length}`,
    `- API routes detected: ${routes.length}`,
    `- Database tables referenced: ${tables.length}`
  ]
  return {
    targetPath: 'docs/DOCUMENTATION_GAPS.md',
    contentMd: lines.join('\n'),
    staleDocs,
    diffSummary: `${gaps.length} gap(s) identified across ${entries.length} indexed files.`
  }
}

export function generateDocumentationContent(
  repoFullName: string,
  commitSha: string,
  kind: DocsKind,
  entries: IndexedFileEntry[],
  existingText: string | null = null
): {targetPath: string; contentMd: string; diffSummary: string; staleDocs: string[]} {
  if (kind === 'gaps') return detectDocsGaps(entries)

  const routes = entries.flatMap(e => e.routes.map(r => ({...r, file: e.filePath})))
  const tables = Array.from(new Set(entries.flatMap(e => e.dbRefs.map(d => d.table)))).sort()
  const pkgDeps = Array.from(
    new Set(entries.filter(e => e.filePath.endsWith('package.json')).flatMap(e => e.dependencies))
  )

  if (kind === 'api') {
    const tableRows = routes
      .slice(0, 60)
      .map(r => `| \`${r.method}\` | \`${r.path}\` | \`${r.file}:${r.line}\` |`)
    const generated = [
      `## API Reference (${repoFullName})`,
      `_Generated from commit \`${commitSha.slice(0, 10)}\`. Review auth and request schemas before publishing._`,
      '',
      routes.length
        ? ['| Method | Path | Source |', '| --- | --- | --- |', ...tableRows].join('\n')
        : '_No Express, Next.js, or FastAPI routes detected in indexed files._'
    ].join('\n')
    return {
      targetPath: 'docs/api-reference.md',
      contentMd: mergeManagedDoc(existingText, generated),
      diffSummary: `Documented ${routes.length} detected route(s) in docs/api-reference.md.`,
      staleDocs: routes.length ? [] : ['No routes found']
    }
  }

  if (kind === 'architecture') {
    const topModules = entries
      .filter(e => ['typescript', 'tsx', 'javascript', 'jsx', 'python'].includes(e.language))
      .slice(0, 12)
    const nodes = topModules.map((m, i) => `  M${i}["${m.filePath.split('/').slice(-2).join('/')}"]`)
    const generated = [
      `## Architecture Overview (${repoFullName})`,
      `_Generated from commit \`${commitSha.slice(0, 10)}\`._`,
      '',
      '```mermaid',
      'flowchart LR',
      ...(nodes.length ? nodes : ['  M0["Repository Root"]']),
      '```',
      '',
      `### Database Tables Referenced (${tables.length})`,
      tables.length ? tables.map(t => `- \`${t}\``).join('\n') : '_None detected._'
    ].join('\n')
    return {
      targetPath: 'docs/architecture-generated.md',
      contentMd: mergeManagedDoc(existingText, generated),
      diffSummary: `Generated architecture diagram covering ${topModules.length} module(s) and ${tables.length} table(s).`,
      staleDocs: []
    }
  }

  if (kind === 'changelog') {
    const today = new Date().toISOString().slice(0, 10)
    const generated = [
      `## Unreleased (${today})`,
      `_Draft release notes for \`${repoFullName}\` at \`${commitSha.slice(0, 10)}\`._`,
      '',
      `- Indexed ${entries.length} source files and ${routes.length} API routes.`,
      '- Add user-visible highlights, breaking changes, and migration notes before publishing.'
    ].join('\n')
    return {
      targetPath: 'CHANGELOG.md',
      contentMd: mergeManagedDoc(existingText, generated),
      diffSummary: 'Prepared draft CHANGELOG.md section preserving existing entries.',
      staleDocs: []
    }
  }

  // README
  const hasNode = entries.some(e => e.filePath.endsWith('package.json'))
  const hasPy = entries.some(e => e.filePath.endsWith('requirements.txt'))
  const generated = [
    `## Project Overview (${repoFullName})`,
    `_Generated from commit \`${commitSha.slice(0, 10)}\`._`,
    '',
    '### Setup',
    hasNode ? '- Install Node.js dependencies: `npm ci`' : '',
    hasPy ? '- Install Python dependencies: `pip install -r requirements.txt`' : '',
    '- Configure required environment variables using `.env.example` placeholders (never commit secrets):',
    '  - `DATABASE_URL=<your-database-url>`',
    '',
    '### Key Surface',
    `- Indexed modules: ${entries.length}`,
    `- API routes: ${routes.length}`,
    `- Key dependencies: ${pkgDeps.slice(0, 12).map(d => `\`${d}\``).join(', ') || 'None detected'}`
  ]
    .filter(Boolean)
    .join('\n')

  return {
    targetPath: 'README.md',
    contentMd: mergeManagedDoc(existingText, generated),
    diffSummary: 'Updated README.md managed section while preserving manual content.',
    staleDocs: []
  }
}

export async function generateAndSaveDocsProposal(
  ctx: AuthorizedRepoContext,
  kind: DocsKind
) {
  let stored = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId, ctx.commitSha)
  if (!stored.entries.length) {
    const built = await indexRepository(ctx)
    stored = {commitSha: built.commitSha, entries: built.entries, state: null}
  }

  const probe = generateDocumentationContent(ctx.repoFullName, ctx.commitSha, kind, stored.entries, null)
  let existingText: string | null = null
  try {
    const res = await ctx.api.repos.getContent({
      owner: ctx.owner,
      repo: ctx.repo,
      path: probe.targetPath,
      ref: ctx.commitSha
    })
    if (res?.data?.content && res.data.encoding === 'base64') {
      existingText = Buffer.from(res.data.content, 'base64').toString('utf8')
    }
  } catch {
    existingText = null
  }

  const doc = generateDocumentationContent(ctx.repoFullName, ctx.commitSha, kind, stored.entries, existingText)
  const {rows} = await db.query(
    `INSERT INTO public.repo_docs_proposals(
       github_id, installation_id, repository_id, repo_full_name, commit_sha,
       kind, target_path, content_md, diff_summary, stale_docs, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'preview')
     RETURNING *`,
    [
      ctx.githubId,
      ctx.installationId,
      ctx.repositoryId,
      ctx.repoFullName,
      ctx.commitSha,
      kind,
      doc.targetPath,
      doc.contentMd,
      doc.diffSummary,
      JSON.stringify(doc.staleDocs)
    ]
  )
  return rows[0]
}

export async function publishDocsProposalAsDraftPr(
  ctx: AuthorizedRepoContext,
  proposalId: string
): Promise<{url: string; prNumber: number; branchName: string}> {
  const {rows} = await db.query(
    `SELECT * FROM public.repo_docs_proposals
     WHERE id = $1 AND installation_id = $2 AND repository_id = $3`,
    [proposalId, ctx.installationId, ctx.repositoryId]
  )
  const p = rows[0]
  if (!p) throw new Error('Documentation proposal not found.')
  if (p.pr_url && p.pr_number) {
    return {url: p.pr_url, prNumber: Number(p.pr_number), branchName: p.branch_name}
  }
  if (p.commit_sha !== ctx.commitSha) {
    await db.query(`UPDATE public.repo_docs_proposals SET status = 'superseded', updated_at = now() WHERE id = $1`, [proposalId])
    throw new Error('Default branch changed since preview was generated. Regenerate docs before opening a PR.')
  }

  const branchName =
    'prix/docs-' +
    createHash('sha256')
      .update(p.commit_sha + p.target_path + p.content_md)
      .digest('hex')
      .slice(0, 14)

  const {data: commit} = await ctx.api.repos.getCommit({owner: ctx.owner, repo: ctx.repo, ref: ctx.commitSha, per_page: 1})
  const tree = await ctx.api.git.createTree({
    owner: ctx.owner,
    repo: ctx.repo,
    base_tree: commit.commit.tree.sha,
    tree: [{path: p.target_path, mode: '100644', type: 'blob', content: p.content_md}]
  })
  const nextCommit = await ctx.api.git.createCommit({
    owner: ctx.owner,
    repo: ctx.repo,
    message: `docs: update ${p.target_path} (PRIX ${p.kind})`,
    tree: tree.data.sha,
    parents: [ctx.commitSha]
  })
  await ctx.api.git.createRef({
    owner: ctx.owner,
    repo: ctx.repo,
    ref: 'refs/heads/' + branchName,
    sha: nextCommit.data.sha
  })
  const created = await ctx.api.pulls.create({
    owner: ctx.owner,
    repo: ctx.repo,
    title: `docs: update ${p.target_path}`,
    head: branchName,
    base: ctx.defaultBranch,
    draft: true,
    body: `${p.diff_summary}\n\nGenerated by PRIX from commit \`${p.commit_sha.slice(0, 12)}\`. Manual sections outside managed markers are preserved.`
  })

  await db.query(
    `UPDATE public.repo_docs_proposals
     SET status = 'proposed', pr_number = $2, pr_url = $3, branch_name = $4, updated_at = now()
     WHERE id = $1`,
    [proposalId, created.data.number, created.data.html_url, branchName]
  )
  return {url: created.data.html_url, prNumber: created.data.number, branchName}
}
