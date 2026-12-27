import {createHash} from 'node:crypto'
import type {Context} from 'probot'
import {canAccessSelectedRepo} from './eligibility'
import type {PrixConfig} from './prix-config'

type Thread = {
  id: number
  path: string
  body: string
  user?: {type: string; login: string}
  in_reply_to_id?: number
}
const owned = (c: Thread) =>
  c.user?.type === 'Bot' &&
  c.user.login.toLowerCase() ===
    (process.env.GITHUB_APP_NAME || 'prix-ai-automation').toLowerCase() +
      '[bot]'
const tag = /<!-- prix-finding:([a-f0-9]{24}) -->\s*$/
const decision =
  /^<!-- prix-decision:(fixed|partial|reopen|false-positive|intentional|debt):(\d+) -->/
export function fingerprint(
  rule: string,
  title: string,
  symbol: string,
  code: string
) {
  const normalized = [
    rule,
    title.toLowerCase().trim(),
    symbol,
    code.replace(/\s+/g, ' ').trim()
  ]
  return createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex')
    .slice(0, 24)
}
export function trackFindings<
  T extends {path: string; message: string; confidence: string}
>(
  items: T[],
  comments: Thread[],
  renames: Map<string, string>,
  config: PrixConfig,
  now = Date.now()
) {
  const prior = new Map<string, Thread>()
  const decisions = new Map<number, RegExpExecArray>()
  for (const c of comments) {
    if (!owned(c)) continue
    const key = tag.exec(c.body)?.[1]
    if (key && !c.in_reply_to_id)
      prior.set((renames.get(c.path) ?? c.path) + ':' + key, c)
    const d = decision.exec(c.body)
    if (d && c.in_reply_to_id) decisions.set(c.in_reply_to_id, d)
  }
  const links: string[] = []
  let duplicates = 0,
    suppressed = 0,
    reopened = 0
  const keep = items.filter(item => {
    const key = tag.exec(item.message)?.[1]
    if (!key) return true
    if (
      config.suppressions.some(
        s =>
          s.id === key &&
          s.path === item.path &&
          (!s.until || Date.parse(s.until) > now)
      )
    ) {
      suppressed++
      return false
    }
    const previous = prior.get(item.path + ':' + key)
    if (!previous) return true
    const d = decisions.get(previous.id)
    const expired = d && Number(d[2]) > 0 && Number(d[2]) <= now
    const status = d?.[1] ?? 'open'
    const label =
      '[Discussion ' + previous.id + '](#discussion_r' + previous.id + ')'
    if (expired || status === 'fixed' || status === 'reopen') {
      reopened++
      item.message =
        '**Previously reported** · ' + label + '\n\n' + item.message
      return true
    }
    if (['false-positive', 'intentional', 'debt'].includes(status)) suppressed++
    else duplicates++
    links.push(label + ' · ' + status)
    return false
  })
  const summary =
    duplicates + suppressed + reopened
      ? '\n\n### Follow-up\n' +
        duplicates +
        ' repeated · ' +
        suppressed +
        ' suppressed · ' +
        reopened +
        ' reopened · ' +
        (keep.length - reopened) +
        ' new\n\n' +
        links.slice(0, 20).join('  \n')
      : ''
  return {keep, summary}
}

export async function triage(
  ctx: Context<'pull_request_review_comment.created'>,
  args: string[]
) {
  const {comment, repository, installation, pull_request: pr} = ctx.payload
  const api = ctx.octokit,
    repo = ctx.repo()
  if (
    !comment.in_reply_to_id ||
    !comment.user ||
    pr.state !== 'open' ||
    !(await canAccessSelectedRepo(repository, Number(installation?.id)))
  )
    return
  const {data: permission} = await api.repos.getCollaboratorPermissionLevel({
    ...repo,
    username: comment.user.login
  })
  if (
    permission.user?.id !== comment.user.id ||
    !['admin', 'maintain', 'write'].includes(permission.permission)
  )
    return
  const id = comment.in_reply_to_id
  const {data: root} = await api.pulls.getReviewComment({
    ...repo,
    comment_id: id
  })
  if (!owned(root as Thread) || !tag.test(root.body)) return
  const reply = (body: string) =>
    api.pulls.createReplyForReviewComment({
      ...repo,
      pull_number: pr.number,
      comment_id: id,
      body
    })
  const [status, ...rest] = args
  const until = rest[0]?.startsWith('until=')
    ? rest.shift()!.slice(6)
    : undefined
  const expires = until === undefined ? 0 : Date.parse(until)
  if (
    ![
      'fixed',
      'partial',
      'reopen',
      'false-positive',
      'intentional',
      'debt'
    ].includes(status) ||
    !rest.length ||
    (until !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(until) ||
        !Number.isFinite(expires) ||
        expires <= Date.now() ||
        new Date(expires).toISOString().slice(0, 10) !== until))
  ) {
    await reply(
      'Use `!prix triage <fixed|partial|reopen|false-positive|intentional|debt> [until=YYYY-MM-DD] <reason>`.'
    )
    return
  }
  await reply(
    '<!-- prix-decision:' +
      status +
      ':' +
      expires +
      ' -->\nRecorded **' +
      status +
      '**' +
      (until ? ' until ' + until + ' UTC' : '') +
      ' · [Reason](#discussion_r' +
      comment.id +
      ').'
  )
}
