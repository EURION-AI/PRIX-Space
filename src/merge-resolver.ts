/**
 * PRIX Merge Conflict Resolver (`!prix merge`)
 *
 * Safe, consistent flow:
 *   1. Pre-flight check on PR state & mergeability (retries briefly while GitHub computes it).
 *   2. DB-backed atomic idempotency (`merge_resolutions`) prevents duplicate runs/billing
 *      for the same `(repo, pr, head_sha, base_sha)`.
 *   3. Local git merge using `diff3` (gives the LLM ancestor + ours + theirs context).
 *   4. Deterministic guards reject binary files, delete/modify conflicts, lockfiles,
 *      oversized files, and too many conflicted files before burning AI credits.
 *   5. Resolves only conflict hunks via `bot.chatStructured()` (routed through `dispatch()`),
 *      verifies zero leftover conflict markers, and commits cleanly without touching
 *      non-conflicted lines.
 *   6. Default target: helper PR into `head` branch on same-repo PRs (keeps original PR
 *      discussion/CI alive); falls back to new PR into `base` on forks or `--new-pr`.
 *      Never force-pushes or mutates user branches directly.
 */

import * as crypto from 'crypto'
import {lstatSync, realpathSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import * as path from 'path'
import {z} from 'zod'
import type {Bot} from './bot'
import {db} from './supabase'
import {BRANDING} from './url-config'
import {prixSpawn, sleep} from './utils'

export const MAX_CONFLICT_FILES = 10
export const MAX_CONFLICT_HUNKS_PER_FILE = 15
export const MAX_FILE_BYTES = 120_000
export const MAX_HUNK_CHARS = 24_000
const CONTEXT_LINES = 12
const STALE_RUN_MINUTES = 15
const REPO_NAME_REGEX = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/

export type TargetMode = 'head_branch' | 'new_base_pr'
export type ResolutionStrategy = 'keep_ours' | 'keep_theirs' | 'combine' | 'manual_review'
export type ResolutionConfidence = 'high' | 'medium' | 'low'

export interface ConflictHunk {
  index: number
  startLine: number // 0-indexed inclusive in lines[]
  endLine: number // 0-indexed exclusive in lines[]
  ours: string
  ancestor: string | null
  theirs: string
  oursLabel: string
  theirsLabel: string
  contextBefore: string
  contextAfter: string
}

export interface HunkResolution {
  resolvedContent: string
  strategy: ResolutionStrategy
  confidence: ResolutionConfidence
  summary: string
}

export interface ResolvedFileSummary {
  file: string
  hunks: number
  strategies: ResolutionStrategy[]
  lowestConfidence: ResolutionConfidence
  notes: string[]
  sensitive: boolean
}

export interface MergeResolutionResult {
  status: 'completed' | 'needs_manual' | 'failed'
  targetMode: TargetMode
  targetBranch: string
  resolutionBranch?: string
  resolutionPrNumber?: number
  resolutionPrUrl?: string
  files: ResolvedFileSummary[]
  blockedFiles?: Array<{file: string; reason: string}>
  error?: string
}

const HunkResolutionZod = z.object({
  resolvedContent: z.string(),
  strategy: z.enum(['keep_ours', 'keep_theirs', 'combine', 'manual_review']),
  confidence: z.enum(['high', 'medium', 'low']),
  summary: z.string().min(1).max(300)
})

const HUNK_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['resolvedContent', 'strategy', 'confidence', 'summary'],
  properties: {
    resolvedContent: {
      type: 'string',
      description:
        'The exact resolved code that replaces the conflict block (NO conflict markers, NO markdown fences).'
    },
    strategy: {
      type: 'string',
      enum: ['keep_ours', 'keep_theirs', 'combine', 'manual_review']
    },
    confidence: {
      type: 'string',
      enum: ['high', 'medium', 'low']
    },
    summary: {
      type: 'string',
      description: 'Concise 1-line explanation of how this conflict was resolved.'
    }
  }
}

const LOCKFILE_HINTS: Record<string, string> = {
  'package-lock.json': 'npm install',
  'pnpm-lock.yaml': 'pnpm install',
  'yarn.lock': 'yarn install',
  'bun.lock': 'bun install',
  'bun.lockb': 'bun install',
  'cargo.lock': 'cargo check',
  'poetry.lock': 'poetry lock --no-update',
  'composer.lock': 'composer update --lock',
  'go.sum': 'go mod tidy',
  'gemfile.lock': 'bundle install',
  'uv.lock': 'uv lock',
  'pipfile.lock': 'pipenv lock'
}

const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /(^|\/)(auth|security|crypto|session|oauth|permission|rbac|acl)(\/|\.|$)/i,
  /(^|\/)(billing|payment|stripe|razorpay|paypal|checkout|ledger|subscription|webhook)(\/|\.|$)/i,
  /(^|\/)(migrations?|schema|prisma)(\/|\.|$)/i,
  /^\.github\/workflows\//i,
  /(^|\/)\.env/i,
  /dockerfile$/i
]

const CONFLICT_MARKER_LINE_RE = /^(<{7}(?: |$)|\x7c{7}(?: |$)|={7}\r?$|>{7}(?: |$))/m

export function hasConflictMarkers(content: string): boolean {
  return CONFLICT_MARKER_LINE_RE.test(content)
}

export function isLockfile(filePath: string): boolean {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase()
  return Object.prototype.hasOwnProperty.call(LOCKFILE_HINTS, base)
}

export function getLockfileRegenHint(filePath: string): string | null {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase()
  return LOCKFILE_HINTS[base] || null
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192)
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export function isSensitivePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return SENSITIVE_PATH_PATTERNS.some(re => re.test(normalized))
}

export function chooseTargetMode(opts: {
  isFork: boolean
  forceNewPr: boolean
  headRef: string
  baseRef: string
}): {targetMode: TargetMode; targetBranch: string} {
  if (!opts.isFork && !opts.forceNewPr) {
    return {targetMode: 'head_branch', targetBranch: opts.headRef}
  }
  return {targetMode: 'new_base_pr', targetBranch: opts.baseRef}
}

export function detectEol(content: string): '\r\n' | '\n' {
  const crlfCount = (content.match(/\r\n/g) || []).length
  const lfCount = (content.replace(/\r\n/g, '').match(/\n/g) || []).length
  return crlfCount > lfCount ? '\r\n' : '\n'
}

/**
 * Parses standard 2-way and diff3 git conflict hunks from file content.
 * Throws if markers are malformed or nested so we never corrupt a file.
 */
export function parseConflictHunks(content: string): {hunks: ConflictHunk[]; eol: '\r\n' | '\n'} {
  const eol = detectEol(content)
  const rawLines = content.split(/\r?\n/)
  const hunks: ConflictHunk[] = []

  let i = 0
  while (i < rawLines.length) {
    const line = rawLines[i]
    if (/^<{7}(?: |$)/.test(line)) {
      const startLine = i
      const oursLabel = line.slice(7).trim()
      const oursLines: string[] = []
      const ancestorLines: string[] = []
      const theirsLines: string[] = []
      let hasAncestor = false
      let section: 'ours' | 'ancestor' | 'theirs' = 'ours'
      let theirsLabel = ''
      let foundEnd = false

      i++
      while (i < rawLines.length) {
        const cur = rawLines[i]
        if (/^<{7}(?: |$)/.test(cur)) {
          throw new Error(`Nested conflict marker at line ${i + 1}`)
        }
        if (/^\|{7}(?: |$)/.test(cur) && section === 'ours') {
          hasAncestor = true
          section = 'ancestor'
          i++
          continue
        }
        if (cur === '=======' && (section === 'ours' || section === 'ancestor')) {
          section = 'theirs'
          i++
          continue
        }
        if (/^>{7}(?: |$)/.test(cur) && section === 'theirs') {
          theirsLabel = cur.slice(7).trim()
          foundEnd = true
          i++
          break
        }
        if (section === 'ours') oursLines.push(cur)
        else if (section === 'ancestor') ancestorLines.push(cur)
        else theirsLines.push(cur)
        i++
      }

      if (!foundEnd) {
        throw new Error(`Unterminated conflict marker starting at line ${startLine + 1}`)
      }

      const endLine = i
      const ctxStart = Math.max(0, startLine - CONTEXT_LINES)
      const ctxEnd = Math.min(rawLines.length, endLine + CONTEXT_LINES)

      hunks.push({
        index: hunks.length,
        startLine,
        endLine,
        ours: oursLines.join(eol),
        ancestor: hasAncestor ? ancestorLines.join(eol) : null,
        theirs: theirsLines.join(eol),
        oursLabel,
        theirsLabel,
        contextBefore: rawLines.slice(ctxStart, startLine).join(eol),
        contextAfter: rawLines.slice(endLine, ctxEnd).join(eol)
      })
      continue
    }
    i++
  }

  return {hunks, eol}
}

/**
 * Replaces conflict hunks in reverse order so earlier line indices stay valid.
 * Preserves all non-conflicted code and original line endings.
 */
export function applyHunkResolutions(
  content: string,
  hunks: ConflictHunk[],
  resolutions: HunkResolution[],
  eol: '\r\n' | '\n'
): string {
  if (hunks.length !== resolutions.length) {
    throw new Error('Resolution count does not match conflict hunk count')
  }
  const lines = content.split(/\r?\n/)
  for (let idx = hunks.length - 1; idx >= 0; idx--) {
    const hunk = hunks[idx]
    const resolved = resolutions[idx].resolvedContent.replace(/\r?\n/g, eol)
    const replacementLines = resolved.length === 0 ? [] : resolved.split(eol)
    lines.splice(hunk.startLine, hunk.endLine - hunk.startLine, ...replacementLines)
  }
  const output = lines.join(eol)
  if (hasConflictMarkers(output)) {
    throw new Error('Resolved output still contains conflict markers')
  }
  return output
}

function lowestConfidenceOf(list: ResolutionConfidence[]): ResolutionConfidence {
  if (list.includes('low')) return 'low'
  if (list.includes('medium')) return 'medium'
  return 'high'
}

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

// ─── DB Idempotency Helpers (`merge_resolutions`) ─────────────

export interface ClaimResult {
  claimed: boolean
  resolutionId?: string
  existing?: {
    id: string
    status: 'running' | 'completed'
    resolutionPrNumber: number | null
    resolutionPrUrl: string | null
  }
}

export async function claimMergeResolution(params: {
  githubId: number
  repoFullName: string
  prNumber: number
  headSha: string
  baseSha: string
  targetMode: TargetMode
  targetBranch: string
}): Promise<ClaimResult> {
  // Recover abandoned runs (e.g., container restart mid-merge)
  await db.query(
    `UPDATE merge_resolutions
     SET status = 'failed', error_message = 'Timed out before completion', updated_at = NOW()
     WHERE status = 'running' AND updated_at < NOW() - make_interval(mins => $1)`,
    [STALE_RUN_MINUTES]
  )

  const inserted = await db.query(
    `INSERT INTO merge_resolutions
       (github_id, repo_full_name, pr_number, head_sha, base_sha, target_mode, target_branch, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'running')
     ON CONFLICT (repo_full_name, pr_number, head_sha, base_sha)
       WHERE status IN ('running', 'completed')
     DO NOTHING
     RETURNING id`,
    [
      params.githubId,
      params.repoFullName,
      params.prNumber,
      params.headSha,
      params.baseSha,
      params.targetMode,
      params.targetBranch
    ]
  )

  if (inserted.rows[0]?.id) {
    return {claimed: true, resolutionId: String(inserted.rows[0].id)}
  }

  const existingRes = await db.query(
    `SELECT id, status, resolution_pr_number, resolution_pr_url
     FROM merge_resolutions
     WHERE repo_full_name = $1 AND pr_number = $2 AND head_sha = $3 AND base_sha = $4
       AND status IN ('running', 'completed')
     LIMIT 1`,
    [params.repoFullName, params.prNumber, params.headSha, params.baseSha]
  )
  const row = existingRes.rows[0]
  return {
    claimed: false,
    existing: row
      ? {
          id: String(row.id),
          status: row.status,
          resolutionPrNumber: row.resolution_pr_number ? Number(row.resolution_pr_number) : null,
          resolutionPrUrl: row.resolution_pr_url || null
        }
      : undefined
  }
}

export async function finalizeMergeResolution(
  id: string,
  result: MergeResolutionResult
): Promise<void> {
  await db.query(
    `UPDATE merge_resolutions
     SET status = $2,
         resolution_branch = $3,
         resolution_pr_number = $4,
         resolution_pr_url = $5,
         conflict_files = $6::jsonb,
         error_message = $7,
         updated_at = NOW()
     WHERE id = $1 AND status = 'running'`,
    [
      id,
      result.status,
      result.resolutionBranch || null,
      result.resolutionPrNumber || null,
      result.resolutionPrUrl || null,
      JSON.stringify(
        result.files.map(f => ({
          file: f.file,
          hunks: f.hunks,
          strategies: f.strategies,
          lowestConfidence: f.lowestConfidence,
          sensitive: f.sensitive
        }))
      ),
      result.error ? result.error.slice(0, 500) : null
    ]
  )
}

/**
 * Polls `pulls.get` briefly when GitHub hasn't finished calculating `mergeable`.
 */
export async function fetchPullRequestWithMergeable(
  octokit: any,
  owner: string,
  repo: string,
  prNumber: number,
  maxAttempts = 3
): Promise<any> {
  let prData: any = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const resp = await octokit.pulls.get({owner, repo, pull_number: prNumber})
    prData = resp.data
    if (prData.state !== 'open' || prData.mergeable !== null) {
      return prData
    }
    if (attempt < maxAttempts) {
      await sleep(1500)
    }
  }
  return prData
}

function classifyUnmergedEntries(cwd: string): {
  contentConflicts: string[]
  deleteModifyConflicts: string[]
} {
  const ls = prixSpawn('git', ['ls-files', '--unmerged', '-z'], {cwd})
  if (ls.status !== 0) {
    throw new Error(`Failed to inspect unmerged files: ${ls.stderr}`)
  }
  const stagesByFile = new Map<string, Set<string>>()
  for (const record of ls.stdout.split('\0')) {
    if (!record) continue
    const tabIdx = record.indexOf('\t')
    if (tabIdx === -1) continue
    const meta = record.slice(0, tabIdx).trim().split(/\s+/)
    const stage = meta[2]
    const file = record.slice(tabIdx + 1)
    if (!stagesByFile.has(file)) stagesByFile.set(file, new Set())
    stagesByFile.get(file)!.add(stage)
  }

  const contentConflicts: string[] = []
  const deleteModifyConflicts: string[] = []
  for (const [file, stages] of stagesByFile.entries()) {
    // Normal modify/modify conflict has both stage 2 (ours) and stage 3 (theirs).
    if (stages.has('2') && stages.has('3')) {
      contentConflicts.push(file)
    } else {
      deleteModifyConflicts.push(file)
    }
  }
  return {contentConflicts, deleteModifyConflicts}
}

async function resolveHunkWithBot(
  bot: Bot,
  filePath: string,
  hunk: ConflictHunk,
  prNumber: number,
  targetBranch: string,
  headBranch: string
): Promise<HunkResolution | null> {
  const totalSize =
    hunk.ours.length + (hunk.ancestor?.length || 0) + hunk.theirs.length
  if (totalSize > MAX_HUNK_CHARS) {
    return {
      resolvedContent: '',
      strategy: 'manual_review',
      confidence: 'low',
      summary: `Conflict hunk exceeds ${MAX_HUNK_CHARS} character safety limit`
    }
  }

  const systemPrompt = [
    'You are PRIX Merge Resolver, an expert software engineer resolving a single Git merge conflict hunk.',
    'Rules:',
    '1. Return ONLY valid JSON matching the requested schema.',
    '2. `resolvedContent` must contain the exact final code with NO conflict markers (<<<<<<<, |||||||, =======, >>>>>>>) and NO markdown code fences.',
    '3. Preserve the intent of BOTH branches whenever they make non-contradictory changes (combine them cleanly).',
    '4. Never invent unrelated changes, never refactor surrounding code, and never drop bug fixes or security checks from either branch.',
    '5. If the two sides are genuinely contradictory in a way that cannot be safely resolved without product/human intent, set `strategy` to "manual_review" and `confidence` to "low".',
    '6. Keep indentation, quotes, and formatting consistent with the surrounding context.'
  ].join('\n')

  const userPrompt = [
    `PR #${prNumber}: merging base branch \`${targetBranch}\` (THEIRS) into PR branch \`${headBranch}\` (OURS).`,
    `File: ${filePath}`,
    `Conflict hunk #${hunk.index + 1}`,
    '',
    '### Context BEFORE conflict',
    '```',
    hunk.contextBefore,
    '```',
    '',
    hunk.ancestor !== null
      ? `### Common ANCESTOR (original before either branch changed)\n\`\`\`\n${hunk.ancestor}\n\`\`\`\n`
      : '',
    `### OURS (PR branch: ${hunk.oursLabel || headBranch})`,
    '```',
    hunk.ours,
    '```',
    '',
    `### THEIRS (Base branch: ${hunk.theirsLabel || targetBranch})`,
    '```',
    hunk.theirs,
    '```',
    '',
    '### Context AFTER conflict',
    '```',
    hunk.contextAfter,
    '```'
  ].join('\n')

  const maxTokens = Math.min(4096, Math.max(1024, Math.ceil(totalSize / 2) + 512))
  return bot.chatStructured<HunkResolution>(
    systemPrompt,
    userPrompt,
    HunkResolutionZod,
    'merge_conflict_resolution',
    HUNK_JSON_SCHEMA,
    maxTokens
  )
}

export async function runMergeResolution(params: {
  octokit: any
  installationId: number
  owner: string
  repo: string
  prData: any
  targetMode: TargetMode
  targetBranch: string
  bot: Bot
}): Promise<MergeResolutionResult> {
  const {octokit, installationId, owner, repo, prData, targetMode, targetBranch, bot} = params
  const prNumber: number = prData.number
  const headSha: string = prData.head.sha
  const baseSha: string = prData.base.sha
  const headRef: string = prData.head.ref
  const baseRef: string = prData.base.ref
  const headRepoFullName: string = prData.head?.repo?.full_name || `${owner}/${repo}`
  const baseRepoFullName = `${owner}/${repo}`

  if (!REPO_NAME_REGEX.test(baseRepoFullName) || !REPO_NAME_REGEX.test(headRepoFullName)) {
    return {
      status: 'failed',
      targetMode,
      targetBranch,
      files: [],
      error: 'Invalid repository name in pull request metadata.'
    }
  }

  const shortSha = headSha.slice(0, 7)
  const shortBase = baseSha.slice(0, 5)
  const resolutionBranch = `prix/resolve-pr-${prNumber}-${shortSha}-${shortBase}`
  const tempDir = path.join(tmpdir(), `prix-merge-${crypto.randomUUID()}`)
  const askpassPath = path.join(tmpdir(), `.git-askpass-${crypto.randomUUID()}${process.platform === 'win32' ? '.cmd' : ''}`)
  const askpassEnv = {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.username', GIT_CONFIG_VALUE_0: 'x-access-token', GIT_ASKPASS: askpassPath, GIT_TERMINAL_PROMPT: '0'}

  const fail = (
    status: 'needs_manual' | 'failed',
    error: string,
    blockedFiles?: Array<{file: string; reason: string}>,
    files: ResolvedFileSummary[] = []
  ): MergeResolutionResult => ({
    status,
    targetMode,
    targetBranch,
    files,
    blockedFiles,
    error
  })

  try {
    const tokenResp = await octokit.apps.createInstallationAccessToken({
      installation_id: installationId
    })
    const token: string = tokenResp.data.token
    if (!token) return fail('failed', 'Unable to obtain installation access token.')

    mkdirSync(tempDir, {recursive: true})
    const isWin = process.platform === 'win32'
    writeFileSync(
      askpassPath,
      isWin ? `@echo off\r\necho ${token}\r\n` : `#!/bin/sh\nprintf '%s\\n' '${token.replace(/'/g, "'\\''")}'\n`,
      isWin ? {} : {mode: 0o700}
    )

    const baseCloneUrl = `https://github.com/${baseRepoFullName}.git`
    const headCloneUrl = `https://github.com/${headRepoFullName}.git`

    // Partial blobless clone preserves full commit graph for merge-base without downloading all historical blobs.
    let cloneRes = prixSpawn(
      'git',
      ['clone', '--quiet', '--no-checkout', '--filter=blob:none', baseCloneUrl, '.'],
      {cwd: tempDir, env: askpassEnv}
    )
    if (cloneRes.status !== 0) {
      rmSync(tempDir, {recursive: true, force: true})
      mkdirSync(tempDir, {recursive: true})
      cloneRes = prixSpawn('git', ['clone', '--quiet', '--no-checkout', baseCloneUrl, '.'], {
        cwd: tempDir,
        env: askpassEnv
      })
    }
    if (cloneRes.status !== 0) {
      return fail('failed', 'Failed to clone repository for conflict resolution.')
    }

    const fetchBase = prixSpawn('git', ['fetch', '--quiet', 'origin', baseSha], {
      cwd: tempDir,
      env: askpassEnv
    })
    if (fetchBase.status !== 0) {
      return fail('failed', `Failed to fetch target branch commit (${baseRef}).`)
    }

    // Fetch the PR head via GitHub's base-repo ref so forks (even deleted/private ones) work reliably.
    let fetchHead = prixSpawn('git', ['fetch', '--quiet', 'origin', `refs/pull/${prNumber}/head`], {
      cwd: tempDir,
      env: askpassEnv
    })
    if (fetchHead.status === 0) {
      const fetchedSha = prixSpawn('git', ['rev-parse', 'FETCH_HEAD'], {cwd: tempDir}).stdout.trim()
      if (fetchedSha !== headSha) {
        return fail(
          'needs_manual',
          'This pull request received new commits while PRIX was preparing the merge. Please re-run `!prix merge`.'
        )
      }
    } else {
      fetchHead = prixSpawn('git', ['fetch', '--quiet', headCloneUrl, headSha], {
        cwd: tempDir,
        env: askpassEnv
      })
    }
    if (fetchHead.status !== 0) {
      return fail('failed', `Failed to fetch pull request commit (${headRef}).`)
    }

    prixSpawn('git', ['config', 'user.name', BRANDING.BOT_NAME], {cwd: tempDir})
    prixSpawn('git', ['config', 'user.email', BRANDING.BOT_EMAIL], {cwd: tempDir})
    prixSpawn('git', ['config', 'merge.conflictStyle', 'diff3'], {cwd: tempDir})

    const checkoutRes = prixSpawn('git', ['checkout', '-B', resolutionBranch, headSha], {cwd: tempDir, env: askpassEnv})
    if (checkoutRes.status !== 0) {
      return fail('failed', 'Failed to check out pull request commit.')
    }

    // Attempt merge of base commit into our new resolution branch (never mutates user branch).
    const mergeRes = prixSpawn('git', ['merge', '--no-commit', '--no-ff', baseSha], {cwd: tempDir, env: askpassEnv})

    const {contentConflicts, deleteModifyConflicts} = classifyUnmergedEntries(tempDir)
    const totalConflicts = contentConflicts.length + deleteModifyConflicts.length

    if (mergeRes.status === 0 && totalConflicts === 0) {
      return fail(
        'needs_manual',
        'No merge conflicts were found when merging the latest target branch locally.'
      )
    }

    if (totalConflicts === 0) {
      return fail('failed', 'Git merge failed without reporting standard conflict files.')
    }

    const blockedFiles: Array<{file: string; reason: string}> = []

    for (const file of deleteModifyConflicts) {
      blockedFiles.push({
        file,
        reason: 'Delete/modify or rename conflict — requires human decision.'
      })
    }

    for (const file of contentConflicts) {
      const hint = getLockfileRegenHint(file)
      if (hint) {
        blockedFiles.push({
          file,
          reason: `Generated lockfile — regenerate locally with \`${hint}\` instead of AI merging.`
        })
        continue
      }
      const absPath = path.resolve(tempDir, file)
      if (!absPath.startsWith(path.resolve(tempDir) + path.sep) || !existsSync(absPath)) {
        blockedFiles.push({file, reason: 'Invalid or missing file path.'})
        continue
      }
      const stat = lstatSync(absPath)
      if (!stat.isFile() || !realpathSync(absPath).startsWith(realpathSync(tempDir) + path.sep) || stat.size > MAX_FILE_BYTES) {
        blockedFiles.push({file, reason: 'Only regular repository files up to 120 KB are supported.'})
        continue
      }
      const buf = readFileSync(absPath)
      if (isBinaryBuffer(buf)) {
        blockedFiles.push({file, reason: 'Binary file conflict cannot be merged automatically.'})
        continue
      }
      if (buf.length > MAX_FILE_BYTES) {
        blockedFiles.push({
          file,
          reason: `File exceeds ${Math.round(MAX_FILE_BYTES / 1000)} KB safety limit.`
        })
      }
    }

    if (contentConflicts.length > MAX_CONFLICT_FILES) {
      return fail(
        'needs_manual',
        `Found ${contentConflicts.length} conflicted files (safety limit is ${MAX_CONFLICT_FILES}). Please resolve manually or split the PR.`,
        blockedFiles
      )
    }

    if (blockedFiles.length > 0) {
      return fail(
        'needs_manual',
        'Some conflicted files cannot be safely auto-resolved.',
        blockedFiles
      )
    }

    const resolvedSummaries: ResolvedFileSummary[] = []
    const manualFiles: Array<{file: string; reason: string}> = []

    for (const file of contentConflicts) {
      const absPath = path.resolve(tempDir, file)
      const content = readFileSync(absPath, 'utf8')
      let parsed: {hunks: ConflictHunk[]; eol: '\r\n' | '\n'}
      try {
        parsed = parseConflictHunks(content)
      } catch (parseErr: any) {
        manualFiles.push({file, reason: parseErr.message || 'Malformed conflict markers.'})
        continue
      }

      if (parsed.hunks.length === 0) {
        manualFiles.push({file, reason: 'No parseable conflict hunks found.'})
        continue
      }
      if (parsed.hunks.length > MAX_CONFLICT_HUNKS_PER_FILE) {
        manualFiles.push({
          file,
          reason: `Has ${parsed.hunks.length} conflict hunks (safety limit is ${MAX_CONFLICT_HUNKS_PER_FILE}).`
        })
        continue
      }

      const hunkResolutions: HunkResolution[] = []
      let abortedFile = false
      for (const hunk of parsed.hunks) {
        const answer = await resolveHunkWithBot(bot, file, hunk, prNumber, baseRef, headRef)
        if (!answer) {
          manualFiles.push({file, reason: `AI failed to produce a valid resolution for hunk #${hunk.index + 1}.`})
          abortedFile = true
          break
        }
        if (answer.strategy === 'manual_review') {
          manualFiles.push({file, reason: `Hunk #${hunk.index + 1} needs human judgment: ${answer.summary}`})
          abortedFile = true
          break
        }
        if (hasConflictMarkers(answer.resolvedContent)) {
          manualFiles.push({file, reason: `AI output for hunk #${hunk.index + 1} still contained conflict markers.`})
          abortedFile = true
          break
        }
        hunkResolutions.push(answer)
      }

      if (abortedFile) continue

      let mergedContent: string
      try {
        mergedContent = applyHunkResolutions(content, parsed.hunks, hunkResolutions, parsed.eol)
      } catch (applyErr: any) {
        manualFiles.push({file, reason: applyErr.message || 'Failed to apply resolved hunks.'})
        continue
      }

      writeFileSync(absPath, mergedContent, 'utf8')
      const stageRes = prixSpawn('git', ['--literal-pathspecs', 'add', '--', file], {cwd: tempDir})
      if (stageRes.status !== 0) {
        manualFiles.push({file, reason: 'Failed to stage resolved file.'})
        continue
      }

      resolvedSummaries.push({
        file,
        hunks: parsed.hunks.length,
        strategies: hunkResolutions.map(r => r.strategy),
        lowestConfidence: lowestConfidenceOf(hunkResolutions.map(r => r.confidence)),
        notes: hunkResolutions.map(r => r.summary),
        sensitive: isSensitivePath(file)
      })
    }

    if (manualFiles.length > 0) {
      return fail(
        'needs_manual',
        'One or more conflicts require human review before creating a PR.',
        manualFiles,
        resolvedSummaries
      )
    }

    const remainingUnmerged = prixSpawn('git', ['diff', '--name-only', '--diff-filter=U'], {cwd: tempDir})
    if (remainingUnmerged.status !== 0 || remainingUnmerged.stdout.trim().length > 0) {
      return fail('needs_manual', 'Some files remained unmerged after resolution.', undefined, resolvedSummaries)
    }

    const commitMsg = `Merge ${baseRef} into ${headRef} (PRIX resolved #${prNumber})`
    const commitRes = prixSpawn('git', ['commit', '--no-edit', '-m', commitMsg], {cwd: tempDir})
    if (commitRes.status !== 0) {
      return fail('failed', 'Failed to commit merge resolution.', undefined, resolvedSummaries)
    }

    const latest = (await octokit.pulls.get({owner, repo, pull_number: prNumber})).data
    if (latest.state !== 'open' || latest.head.sha !== headSha || latest.base.sha !== baseSha ||
        latest.head.ref !== headRef || latest.base.ref !== baseRef) {
      return fail('needs_manual', 'Pull request changed during resolution. Please run the command again.')
    }
    // Push only our new branch — never force-push or modify user branches directly.
    const pushRes = prixSpawn(
      'git',
      ['push', 'origin', `HEAD:refs/heads/${resolutionBranch}`],
      {cwd: tempDir, env: askpassEnv}
    )
    if (pushRes.status !== 0) {
      return fail(
        'failed',
        'Failed to push resolution branch. Ensure the PRIX GitHub App has `Contents: Read & Write` permission.',
        undefined,
        resolvedSummaries
      )
    }

    const prTitle =
      targetMode === 'head_branch'
        ? `[PRIX Merge] Resolve conflicts with ${baseRef} for #${prNumber}`
        : `[PRIX Merge] Conflict-free PR for #${prNumber}: ${prData.title}`.slice(0, 240)

    const resultDraft: MergeResolutionResult = {
      status: 'completed',
      targetMode,
      targetBranch,
      resolutionBranch,
      files: resolvedSummaries
    }

    const prBody = [
      targetMode === 'head_branch'
        ? `Resolves merge conflicts between \`${baseRef}\` and \`${headRef}\` for #${prNumber}.\n\nMerge this helper PR to make #${prNumber} conflict-free while preserving its review history and checks.`
        : `Conflict-free replacement PR for #${prNumber} with \`${baseRef}\` merged cleanly.\n\nReview carefully, run CI checks, and close #${prNumber} after merging.`,
      '',
      `### Resolved Files`,
      `| File | Hunks | Strategy | Confidence | Summary |`,
      `| :--- | :---: | :--- | :---: | :--- |`,
      ...resolvedSummaries.map(f => {
        const flag = f.sensitive ? ' ⚠️' : ''
        const note = f.notes[0]?.replace(/\|/g, '\\|').slice(0, 120) || 'Merged cleanly'
        return `| \`${f.file}\`${flag} | ${f.hunks} | \`${Array.from(new Set(f.strategies)).join(', ')}\` | ${f.lowestConfidence} | ${note} |`
      })
    ].join('\n')

    const createdPr = await octokit.pulls.create({
      owner,
      repo,
      title: prTitle,
      head: resolutionBranch,
      base: targetBranch,
      body: prBody
    })

    return {
      ...resultDraft,
      resolutionPrNumber: createdPr.data.number,
      resolutionPrUrl: createdPr.data.html_url
    }
  } catch (err: any) {
    const status = err?.status || err?.response?.status
    if (status === 403) {
      return fail(
        'failed',
        'GitHub denied permission to push or open a PR. Ensure PRIX has `Contents: Read & Write` and `Pull requests: Read & Write` permissions.'
      )
    }
    return fail('failed', 'Unexpected error during conflict resolution.')
  } finally {
    try {
      rmSync(askpassPath, {force: true})
    } catch {}
    try {
      rmSync(tempDir, {recursive: true, force: true})
    } catch {}
  }
}
