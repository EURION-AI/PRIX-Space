/**
 * Repository Questions & Scoped Chat (Phase 3.4 / Roadmap §4.3)
 *
 * Answers questions (`!prix ask <question>` and dashboard chat) using bounded
 * retrieval strictly scoped to (installation_id, repository_id, commit_sha).
 * Always separates Direct Evidence, Inference, and Limitations, with revision-pinned
 * file/line citations and Mermaid diagrams when helpful.
 */

import {db} from '../supabase'
import type {AuthorizedRepoContext} from './auth'
import {getStoredIndexEntries, indexRepository, type IndexedFileEntry} from './indexer'
import {getApprovedMemoriesForRepo} from './memory'

export interface ChatCitation {
  filePath: string
  startLine: number
  endLine: number
  reason: string
}

export interface RepoChatAnswer {
  conversationId: string
  commitSha: string
  content: string
  citations: ChatCitation[]
  evidence: string[]
  inferences: string[]
  limitations: string[]
  mermaid: string | null
}

function tokenizeQuery(question: string): string[] {
  const stop = new Set([
    'how', 'does', 'what', 'where', 'when', 'which', 'this', 'that', 'with',
    'from', 'into', 'about', 'would', 'could', 'should', 'work', 'works',
    'handled', 'explain', 'architecture', 'break', 'removed', 'remove', 'the',
    'and', 'for', 'are', 'is', 'in', 'of', 'to', 'a', 'an', 'if', 'i'
  ])
  return Array.from(
    new Set(
      question
        .toLowerCase()
        .replace(/[^a-z0-9_./-]/g, ' ')
        .split(/\s+/)
        .filter(t => t.length >= 2 && !stop.has(t))
    )
  ).slice(0, 12)
}

/**
 * Bounded keyword & structural relevance retrieval over indexed file metadata.
 */
export function retrieveRelevantEntries(
  entries: IndexedFileEntry[],
  question: string,
  limit = 10
): Array<{entry: IndexedFileEntry; score: number; matchedOn: string[]}> {
  const terms = tokenizeQuery(question)
  const qLower = question.toLowerCase()
  const isArchQuery = /\b(architecture|overview|structure|modules?|layout)\b/.test(qLower)
  const isAuthQuery = /\b(auth|login|oauth|session|cookie|permission|csrf)\b/.test(qLower)
  const isBillingQuery = /\b(billing|payment|checkout|razorpay|paypal|subscription|quota|plan)\b/.test(qLower)
  const isImpactQuery = /\b(break|remove|delete|depend|caller|impact)\b/.test(qLower)

  const scored: Array<{entry: IndexedFileEntry; score: number; matchedOn: string[]}> = []
  for (const entry of entries) {
    let score = 0
    const matchedOn: string[] = []
    const pathLower = entry.filePath.toLowerCase()

    for (const term of terms) {
      if (pathLower.includes(term)) {
        score += 5
        matchedOn.push(`path:${term}`)
      }
      if (entry.exports.some(e => e.toLowerCase().includes(term))) {
        score += 6
        matchedOn.push(`export:${term}`)
      }
      if (entry.symbols.some(s => s.name.toLowerCase().includes(term))) {
        score += 4
        matchedOn.push(`symbol:${term}`)
      }
      if (entry.routes.some(r => r.path.toLowerCase().includes(term))) {
        score += 6
        matchedOn.push(`route:${term}`)
      }
      if (entry.dbRefs.some(d => d.table.includes(term))) {
        score += 5
        matchedOn.push(`table:${term}`)
      }
      if (entry.calls.some(c => c.toLowerCase().includes(term))) {
        score += 2
        matchedOn.push(`call:${term}`)
      }
    }

    if (isArchQuery && (entry.routes.length > 0 || /index\.(ts|js)|page\.tsx|route\.ts/.test(entry.filePath))) {
      score += 3
      matchedOn.push('entrypoint')
    }
    if (isAuthQuery && /auth|session|security/.test(pathLower)) {
      score += 4
      matchedOn.push('auth-module')
    }
    if (isBillingQuery && /billing|checkout|razorpay|paypal|eligibility|subscription/.test(pathLower)) {
      score += 4
      matchedOn.push('billing-module')
    }
    if (isImpactQuery && entry.imports.some(imp => terms.some(t => imp.toLowerCase().includes(t)))) {
      score += 4
      matchedOn.push('importer')
    }

    if (score > 0) scored.push({entry, score, matchedOn: Array.from(new Set(matchedOn))})
  }

  return scored
    .sort((a, b) => b.score - a.score || a.entry.filePath.localeCompare(b.entry.filePath))
    .slice(0, limit)
}

function buildMermaidGraph(entries: IndexedFileEntry[]): string | null {
  if (entries.length < 2) return null
  const nodes = entries.slice(0, 8)
  const idMap = new Map<string, string>()
  nodes.forEach((n, i) => idMap.set(n.filePath, `N${i}`))
  const lines = ['flowchart LR']
  for (const n of nodes) {
    const label = n.filePath
      .split('/')
      .slice(-2)
      .join('/')
      .replace(/[`"[\]<>\r\n]/g, '')
    lines.push(`  ${idMap.get(n.filePath)}["${label}"]`)
  }
  let edges = 0
  for (const n of nodes) {
    for (const imp of n.imports) {
      if (!imp.startsWith('.') && !imp.startsWith('@/')) continue
      const stem = imp.replace(/^@\//, '').replace(/^\.+\//, '').replace(/\.(ts|tsx|js|jsx|mjs|cjs|py)$/, '')
      const target = nodes.find(m => m.filePath.replace(/\.(ts|tsx|js|jsx|mjs|cjs|py)$/, '').endsWith(stem))
      if (target && target.filePath !== n.filePath && edges < 12) {
        lines.push(`  ${idMap.get(n.filePath)} --> ${idMap.get(target.filePath)}`)
        edges++
      }
    }
  }
  return edges > 0 ? lines.join('\n') : null
}

/**
 * Generates a grounded, evidence-backed answer strictly scoped to this repository.
 */
export function synthesizeAnswer(
  repoFullName: string,
  commitSha: string,
  question: string,
  entries: IndexedFileEntry[],
  truncated: boolean,
  approvedRules: string[]
): Omit<RepoChatAnswer, 'conversationId'> {
  const hits = retrieveRelevantEntries(entries, question, 10)
  const citations: ChatCitation[] = []
  const evidence: string[] = []
  const inferences: string[] = []
  const limitations: string[] = []

  if (truncated) {
    limitations.push('Repository index reached the file cap; some modules outside the indexed set may not appear.')
  }
  limitations.push('Answers are grounded in static index metadata (imports, exports, symbols, routes, DB references) without executing code.')

  if (hits.length === 0) {
    return {
      commitSha,
      content: `No indexed files in \`${repoFullName}\` at \`${commitSha.slice(0, 8)}\` directly matched your question. Try naming a specific file, symbol, route, or database table.`,
      citations: [],
      evidence: [],
      inferences: [],
      limitations,
      mermaid: null
    }
  }

  const queryTerms = tokenizeQuery(question)
  for (const {entry, matchedOn} of hits) {
    const matchedSym = entry.symbols.find(s =>
      queryTerms.some(t => s.name.toLowerCase().includes(t))
    )
    const matchedRoute = entry.routes.find(r =>
      queryTerms.some(t => r.path.toLowerCase().includes(t))
    )
    const matchedDb = entry.dbRefs.find(d =>
      queryTerms.some(t => d.table.toLowerCase().includes(t))
    )
    const anchorLine =
      matchedRoute?.line ?? matchedSym?.line ?? matchedDb?.line ?? entry.symbols[0]?.line ?? 1
    const maxLines = entry.lineCount || anchorLine
    const startLine = Math.min(Math.max(1, anchorLine), maxLines)
    const nextSymLine = entry.symbols
      .map(s => s.line)
      .filter(l => l > startLine)
      .sort((a, b) => a - b)[0]
    const endLine = nextSymLine
      ? Math.min(maxLines, Math.max(startLine, nextSymLine - 1), startLine + 40)
      : Math.min(maxLines, startLine + 25)
    citations.push({
      filePath: entry.filePath,
      startLine,
      endLine,
      reason: matchedOn.join(', ') || 'structural match'
    })
    const parts: string[] = []
    if (entry.exports.length) parts.push(`exports \`${entry.exports.slice(0, 5).join(', ')}\``)
    if (entry.routes.length) {
      const rankedRoutes = [...entry.routes].sort((a, b) => {
        const aHit = queryTerms.some(t => a.path.toLowerCase().includes(t)) ? 1 : 0
        const bHit = queryTerms.some(t => b.path.toLowerCase().includes(t)) ? 1 : 0
        return bHit - aHit
      })
      parts.push(`routes ${rankedRoutes.slice(0, 3).map(r => `\`${r.method} ${r.path}\``).join(', ')}`)
    }
    if (entry.dbRefs.length) {
      const tables = Array.from(new Set(entry.dbRefs.map(d => d.table))).slice(0, 4)
      parts.push(`DB tables \`${tables.join(', ')}\``)
    }
    const matchReason = matchedOn.length
      ? `matched on ${matchedOn.slice(0, 4).join(', ')}`
      : 'structural match'
    evidence.push(`\`${entry.filePath}:${startLine}-${endLine}\` — ${parts.join('; ') || matchReason}`)
  }

  const allImporters = hits.filter(h => h.matchedOn.includes('importer')).map(h => h.entry.filePath)
  if (allImporters.length) {
    inferences.push(`Removing or altering matched modules may affect callers in: ${allImporters.slice(0, 5).map(p => `\`${p}\``).join(', ')}.`)
  } else {
    inferences.push(`Primary logic relevant to this question appears concentrated in \`${hits[0].entry.filePath}\` and its direct imports.`)
  }

  if (approvedRules.length > 0) {
    inferences.push(`Applicable approved repository rule(s): ${approvedRules.slice(0, 3).join(' | ')}`)
  }

  const mermaid = buildMermaidGraph(hits.map(h => h.entry))

  const sections = [
    `Based on \`${repoFullName}\` at commit \`${commitSha.slice(0, 8)}\`:`,
    '',
    '**Direct Evidence**',
    ...evidence.slice(0, 8).map(e => `- ${e}`),
    '',
    '**Inference**',
    ...inferences.map(i => `- ${i}`),
    '',
    '**Limitations**',
    ...limitations.map(l => `- ${l}`)
  ]
  if (mermaid) {
    sections.push('', '```mermaid', mermaid, '```')
  }

  return {
    commitSha,
    content: sections.join('\n'),
    citations,
    evidence,
    inferences,
    limitations,
    mermaid
  }
}

export async function askRepository(
  ctx: AuthorizedRepoContext,
  question: string,
  conversationId?: string
): Promise<RepoChatAnswer> {
  const cleanQ = question.trim().slice(0, 1000)
  if (cleanQ.length < 3) throw new Error('Please enter a question of at least 3 characters.')

  // Load existing index or incrementally build it
  let stored = await getStoredIndexEntries(ctx.installationId, ctx.repositoryId, ctx.commitSha)
  let truncated = Boolean(stored.state?.truncated)
  if (!stored.entries.length) {
    const built = await indexRepository(ctx)
    stored = {commitSha: built.commitSha, entries: built.entries, state: {truncated: built.truncated}}
    truncated = built.truncated
  }

  const memories = await getApprovedMemoriesForRepo(ctx.installationId, ctx.repositoryId)
  const answer = synthesizeAnswer(
    ctx.repoFullName,
    ctx.commitSha,
    cleanQ,
    stored.entries,
    truncated,
    memories.map(m => m.ruleText)
  )

  // Strictly enforce repo-scoped conversation ownership (prevent cross-repo bleed)
  let convId = conversationId
  if (convId) {
    const convCheck = await db.query(
      `SELECT id FROM public.repo_chat_conversations
       WHERE id = $1 AND github_id = $2 AND installation_id = $3 AND repository_id = $4`,
      [convId, ctx.githubId, ctx.installationId, ctx.repositoryId]
    )
    if (!convCheck.rows.length) {
      throw new Error('Conversation does not belong to this authorized repository.')
    }
  } else {
    const inserted = await db.query(
      `INSERT INTO public.repo_chat_conversations(
         github_id, installation_id, repository_id, repo_full_name, commit_sha, title
       ) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [ctx.githubId, ctx.installationId, ctx.repositoryId, ctx.repoFullName, ctx.commitSha, cleanQ.slice(0, 80)]
    )
    convId = inserted.rows[0].id
  }

  await db.query(
    `INSERT INTO public.repo_chat_messages(conversation_id, github_id, role, content, commit_sha)
     VALUES ($1,$2,'user',$3,$4)`,
    [convId, ctx.githubId, cleanQ, ctx.commitSha]
  )
  await db.query(
    `INSERT INTO public.repo_chat_messages(
       conversation_id, github_id, role, content, citations, evidence, inferences, limitations, mermaid, commit_sha
     ) VALUES ($1,$2,'assistant',$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9)`,
    [
      convId,
      ctx.githubId,
      answer.content,
      JSON.stringify(answer.citations),
      JSON.stringify(answer.evidence),
      JSON.stringify(answer.inferences),
      JSON.stringify(answer.limitations),
      answer.mermaid,
      ctx.commitSha
    ]
  )
  await db.query(
    `UPDATE public.repo_chat_conversations SET updated_at = now(), commit_sha = $2 WHERE id = $1`,
    [convId, ctx.commitSha]
  )

  return {conversationId: convId!, ...answer}
}
