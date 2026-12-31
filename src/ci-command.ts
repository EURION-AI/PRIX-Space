import type {Context} from 'probot'
import type {Options} from './options'
import {Denied} from './verification/queue'
import {canAccessSelectedRepo} from './eligibility'
import {readConfig} from './prix-config'
import {diagnose, explain, type Diagnosis} from './ci-diagnostics'

type Event = Context<'issue_comment'>
const marker = '<!-- prix-ci:v1 -->'
const active = new Map<string, Promise<void>>()
const failed = ['failure', 'timed_out', 'action_required', 'startup_failure']

// Serialize simultaneous requests per PR without blocking unrelated repositories.
export async function handleCiCommand(
  ctx: Event,
  args: string[],
  options?: () => Options
) {
  const key = ctx.payload.repository.id + '/' + ctx.payload.issue.number
  const previous = active.get(key)
  const task = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(() => run(ctx, args, options))
  active.set(key, task)
  try {
    await task
  } finally {
    if (active.get(key) === task) active.delete(key)
  }
}

async function jobLog(ctx: Event, job_id: number, signal: AbortSignal) {
  // Fetch the short-lived download link separately so installation headers
  // never reach the storage provider. Bound both the transfer and decoded size.
  const response = await ctx.octokit.request(
    'GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs',
    {
      ...ctx.repo(),
      job_id,
      request: {redirect: 'manual', signal, size: 1024 * 1024}
    }
  )
  if (response.status !== 302 || !response.headers.location) throw Error()
  const url = new URL(response.headers.location)
  if (url.protocol !== 'https:') throw Error()
  const res = await fetch(url, {redirect: 'error', signal})
  if (!res.ok || !res.body) {
    await res.body?.cancel()
    throw Error()
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let remaining = 1024 * 1024,
    log = ''
  try {
    while (remaining > 0) {
      const {done, value} = await reader.read()
      if (done) break
      log += decoder.decode(value.subarray(0, remaining), {stream: true})
      remaining -= value.length
    }
    return log + decoder.decode()
  } finally {
    await reader.cancel()
  }
}

async function run(ctx: Event, args: string[], options?: () => Options) {
  const {repository, issue, installation, comment} = ctx.payload
  const api = ctx.octokit,
    repo = ctx.repo(),
    pull_number = issue.number
  const target = {...repo, issue_number: pull_number}
  const reply = (body: string) => api.issues.createComment({...target, body})
  if (!issue.pull_request)
    return void (await reply('Use `!prix ci` on an open pull request.'))
  const approval =
    args.length === 2 &&
    args[0] === '--approve' &&
    /^[1-9]\d{0,14}$/.test(args[1])
      ? Number(args[1])
      : undefined
  const repair =
    options && (approval || (args.length === 1 && args[0] === '--fix'))
  if (!repair && (args.length > 1 || (args.length && args[0] !== '--explain')))
    return void (await reply(
      'Use `!prix ci`, `!prix ci --explain`, or `!prix ci --fix` to propose a repair.'
    ))
  const request = {signal: AbortSignal.timeout(repair ? 180000 : 45000)}
  const allowed = async () => {
    if (
      !comment.user ||
      !(await canAccessSelectedRepo(repository, Number(installation?.id)))
    )
      return false
    const {data} = await api.repos.getCollaboratorPermissionLevel({
      ...repo,
      username: comment.user.login,
      request
    })
    return (
      ['admin', 'maintain', 'write'].includes(data.permission) &&
      data.user?.id === comment.user.id
    )
  }
  const current = async () =>
    (await api.pulls.get({...repo, pull_number, request})).data
  if (!(await allowed()))
    return void (await reply(
      'CI diagnosis requires write access and a selected repository on an eligible personal installation.'
    ))
  const pr = await current()
  if (pr.state !== 'open')
    return void (await reply('CI diagnosis requires an open pull request.'))
  const sha = pr.head.sha
  const settings = await readConfig(api, repo, pr.base.sha)
  if (!settings.config.features.ci_analysis)
    return void (await reply('CI diagnosis is disabled in the base .prix.yml.'))
  if (repair && options) {
    try {
      const targets: Array<{diagnosis: Diagnosis; jobId: number}> = []
      await report(
        ctx,
        sha,
        pr.base.sha,
        true,
        {signal: AbortSignal.timeout(30000)},
        targets
      )
      const {ciRepair} = await import('./verification/ci-repair')
      const body = await ciRepair(
        ctx,
        pr,
        settings.config,
        options,
        targets,
        approval,
        async () => {
          const latest = await current()
          return (
            latest.state === 'open' &&
            latest.head.sha === sha &&
            latest.base.sha === pr.base.sha &&
            (await allowed())
          )
        }
      )
      if (body) await reply(body)
    } catch (e) {
      await reply(
        e instanceof Denied
          ? e.message
          : 'Could not complete CI repair. Check the PR and usage before retrying.'
      )
    }
    return
  }
  const root = 'https://github.com/' + repository.full_name
  const appId = Number(process.env.APP_ID)
  if (!appId) throw Error()
  let existing: {id: number; body?: string} | undefined
  for (let page = 1; page <= 10; page++) {
    const res = await api.issues.listComments({
      ...target,
      page,
      per_page: 100,
      request
    })
    existing = res.data.find(
      c =>
        c.user?.type === 'Bot' &&
        c.performed_via_github_app?.id === appId &&
        c.body?.startsWith(marker)
    )
    if (
      existing ||
      res.data.length < 100 ||
      !res.headers.link?.includes('rel="next"')
    )
      break
    if (page === 10)
      return void (await reply('CI report lookup exceeded the comment limit.'))
  }
  const delivery = '<!-- prix-ci-request:' + comment.id + ' -->'
  if (existing?.body?.endsWith(delivery)) return
  let summary: string
  try {
    summary = await report(ctx, sha, pr.base.sha, args.length === 1, {
      signal: AbortSignal.timeout(30000)
    })
  } catch {
    summary =
      'Actions data unavailable. Check GitHub App Actions read permission and API limits, then retry.'
  }
  const updatedStamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
  const body = [
    marker,
    '## PRIX CI · [' + sha.slice(0, 8) + '](' + root + '/commit/' + sha + ')',
    summary,
    (existing ? '_Updated in-place ' + updatedStamp + '._ · ' : '') +
      'React with 👍 or 👎 to rate this diagnosis. After a repair, run `!prix verify` (Pro or higher, one operation).',
    delivery
  ].join('\n\n')
  if (existing?.body === body || !(await allowed())) return
  const latest = await current()
  if (
    latest.state !== 'open' ||
    latest.head.sha !== sha ||
    latest.base.sha !== pr.base.sha
  )
    return
  if (existing) {
    await api.issues.updateComment({...repo, comment_id: existing.id, body})
    // Acknowledge the latest trigger comment so users notice the sticky report refreshed.
    await api.reactions
      ?.createForIssueComment?.({
        ...repo,
        comment_id: comment.id,
        content: 'eyes'
      })
      .catch(() => {})
  } else {
    await reply(body)
  }
}

async function report(
  ctx: Event,
  sha: string,
  base: string,
  detailed: boolean,
  request: {signal: AbortSignal},
  targets?: Array<{diagnosis: Diagnosis; jobId: number}>
) {
  const api = ctx.octokit,
    repo = ctx.repo()
  const root =
    'https://github.com/' + ctx.payload.repository.full_name + '/actions/runs/'
  const runs = async (head_sha: string) => {
    const {data} = await api.request('GET /repos/{owner}/{repo}/actions/runs', {
      ...repo,
      head_sha,
      per_page: 100,
      request
    })
    return data
  }
  const data = await runs(sha)
  const head = data.workflow_runs.filter(r => r.head_sha === sha)
  if (!head.length)
    return 'No GitHub Actions runs found for this exact head commit. Check pending or merge-commit checks separately.'
  const notes: string[] = []
  if (data.total_count > 100)
    notes.push('Partial report. Inspected the first 100 runs.')
  const cancelled = head.filter(r => r.conclusion === 'cancelled').length
  const pending = head.filter(r => r.status !== 'completed').length
  if (cancelled) notes.push(cancelled + ' cancelled run(s).')
  if (pending) notes.push(pending + ' unfinished run(s).')
  const failures = head.filter(r => failed.includes(r.conclusion ?? ''))
  if (!failures.length)
    return [
      'No failed runs detected among the inspected workflows.',
      ...notes
    ].join(' ')
  const files = await api.pulls
    .listFiles({
      ...repo,
      pull_number: ctx.payload.issue.number,
      per_page: 100,
      request
    })
    .then(r => new Set(r.data.map(f => f.filename)))
    .catch(() => new Set<string>())
  const baseline = await runs(base).catch(() => null)
  if (!baseline || !baseline.workflow_runs.length)
    notes.push('No comparable base run available.')
  const groups = new Map<string, string[]>()
  let budget = 8
  if (failures.length > 5)
    notes.push('Partial report. Showing the first five failed runs.')
  for (const run of failures.slice(0, 5)) {
    const link = root + run.id
    const matched = baseline?.workflow_runs.some(
      b =>
        b.head_sha === base &&
        b.workflow_id === run.workflow_id &&
        failed.includes(b.conclusion ?? '')
    )
    const label =
      '[Workflow ' +
      run.workflow_id +
      ' · run ' +
      run.id +
      '](' +
      link +
      ')' +
      (matched ? ' — also failed on base (cause may differ)' : '')
    const result = await api
      .request('GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs', {
        ...repo,
        run_id: run.id,
        filter: 'latest',
        per_page: 100,
        request
      })
      .catch(() => null)
    if (!result) {
      notes.push(label + ' — jobs unavailable.')
      continue
    }
    if (result.data.total_count > 100)
      notes.push(label + ' — limited to 100 jobs.')
    const jobs = result.data.jobs.filter(
      j =>
        j.head_sha === sha &&
        j.run_id === run.id &&
        failed.includes(j.conclusion ?? '')
    )
    if (!jobs.length)
      notes.push(
        label +
          ' — no failed job details available. Check startup and approval requirements.'
      )
    for (const job of jobs) {
      if (budget-- <= 0) {
        if (budget === -1)
          notes.push('Partial report. Inspected eight failed jobs.')
        break
      }
      let d: Diagnosis
      if (job.conclusion === 'timed_out') d = {kind: 'Timeout'}
      else {
        try {
          const log = await jobLog(
            ctx,
            job.id,
            AbortSignal.any([request.signal, AbortSignal.timeout(6000)])
          )
          d = log.trim() ? diagnose(log, files) : {kind: 'Unavailable'}
        } catch {
          d = {kind: 'Unavailable'}
        }
      }
      targets?.push({diagnosis: d, jobId: job.id})
      const key = explain(d, detailed)
      const links = groups.get(key) ?? []
      links.push(
        label + ' · [Job ' + job.id + '](' + link + '/job/' + job.id + ')'
      )
      groups.set(key, links)
    }
  }
  return [
    ...Array.from(
      groups,
      ([title, links]) => title + '\n\n' + links.map(l => '- ' + l).join('\n')
    ),
    ...notes
  ].join('\n\n')
}
