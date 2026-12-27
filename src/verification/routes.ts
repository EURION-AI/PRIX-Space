import {z} from 'zod'
import {getSessionFromRequest, timingSafeCompare} from '../auth/session'
import {db} from '../supabase'
import {currentAccount} from '../period'
import {authorize, externalChecks, overlay} from './github'
import {assess, evidence, phases, renderReport} from './evidence'
import {
  cancel,
  claim,
  Denied,
  expire,
  online,
  paid,
  publicJob,
  renew,
  settle,
  type Job
} from './queue'

async function archive(job: Job, sha: string, token: string) {
  const signal = AbortSignal.timeout(25000)
  const response = await fetch(
    'https://api.github.com/repos/' + job.repo + '/tarball/' + sha,
    {headers: {Authorization: 'Bearer ' + token}, redirect: 'manual', signal}
  )
  const url = new URL(response.headers.get('location') ?? '')
  if (response.status !== 302 || url.origin !== 'https://codeload.github.com')
    throw Error()
  const data = await fetch(url, {signal, redirect: 'error'})
  if (!data.ok || !data.body) throw Error()
  const reader = data.body.getReader()
  let bytes = 0
  const chunks: Uint8Array[] = []
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      bytes += item.value.length
      if (bytes > 16 * 1024 * 1024) throw Error()
      chunks.push(item.value)
    }
  } finally {
    await reader.cancel()
  }
  return Buffer.concat(chunks)
}
async function publish(j: Job, body: string) {
  try {
    const {api, repo} = await authorize(j)
    if (j.report_id)
      await api.issues.updateComment({
        ...repo,
        comment_id: Number(j.report_id),
        body
      })
    else await api.issues.createComment({...repo, issue_number: j.pr, body})
    await db.query('UPDATE verification_jobs SET published=true WHERE id=$1', [
      j.id
    ])
  } catch {
    /* Keep the durable dashboard result if comment delivery fails. */
  }
}
const message = z.strictObject({
  id: z.uuid(),
  lease: z.uuid(),
  step: z.enum(phases),
  action: z.enum([
    'heartbeat',
    'baseline',
    'candidate',
    'overlay',
    'finish',
    'abort'
  ]),
  evidence: evidence.optional()
})
export function registerVerification(router: any) {
  router.post('/verification/worker', async (req: any, res: any) => {
    const token = process.env.PRIX_WORKER_TOKEN
    if (
      !token ||
      token.length < 32 ||
      !timingSafeCompare(req.headers.authorization, 'Bearer ' + token)
    )
      return res.sendStatus(403)
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (req.body?.action === 'claim') {
        const j = await claim()
        return res.json(
          j
            ? {
                id: j.id,
                lease: j.lease,
                deadline: j.deadline,
                policy: {
                  runner: j.policy.runner,
                  build: j.policy.build,
                  types: j.policy.types,
                  install: j.policy.install,
                  tests: j.policy.tests,
                  focus: j.policy.focus,
                  coverage: j.policy.coverage
                }
              }
            : null
        )
      }
      const parsed = message.safeParse(req.body)
      if (!parsed.success) return res.sendStatus(400)
      const m = parsed.data
      const j = await renew(m.id, m.lease, m.step)
      if (!j) return res.sendStatus(409)
      try {
        const {api, repo, pr, token} = await authorize(j)
        if (m.action === 'abort') {
          const done = await settle(j, 'partial', 'unavailable')
          if (done)
            await publish(
              done,
              'PRIX verification incomplete. An archive, runtime or worker was unavailable. Check the dashboard before retrying.'
            )
          return res.json({ok: true})
        }
        if (m.action === 'heartbeat') {
          await db.query('UPDATE verification_workers SET seen_at=now()')
          return res.json({ok: true})
        }
        if (m.action === 'overlay') return res.json(await overlay(j, api, repo))
        if (m.action === 'baseline' || m.action === 'candidate') {
          const bytes = await archive(j, j[m.action], token)
          if (!(await renew(j.id, j.lease, m.step))) return res.sendStatus(409)
          return res.type('application/octet-stream').send(bytes)
        }
        if (!m.evidence) return res.sendStatus(400)
        const external = await externalChecks(api, repo, pr, j.policy)
        if (j.policy.proposal) await overlay(j, api, repo)
        const result = assess(j.policy, j.scope, m.evidence, external)
        await authorize(j)
        const done = await settle(j, result.state, 'finished', result)
        if (!done) return res.sendStatus(409)
        await publish(done, renderReport(done, result))
        return res.json({ok: true})
      } catch (e) {
        if (!(e instanceof Denied)) throw e
        await settle(j, 'stale', 'access-or-revision-changed')
        return res.sendStatus(409)
      }
    } catch {
      return res.sendStatus(503)
    }
  })
  router.post('/verification/jobs', async (req: any, res: any) => {
    const session = getSessionFromRequest(req)
    if (!session) return res.sendStatus(401)
    res.setHeader('Cache-Control', 'no-store')
    const id = session.githubId
    const action = req.body?.action
    try {
      if (action === 'cancel') {
        if (!z.uuid().safeParse(req.body.id).success) return res.sendStatus(400)
        const job = await cancel(id, req.body.id)
        if (!job) return res.sendStatus(409)
        await publish(
          job,
          'PRIX verification cancelled. No further operations will be used for this run.'
        )
        return res.json(publicJob(job))
      }
      if (action !== 'list') return res.sendStatus(400)
      const account = await currentAccount(id)
      const enabled =
        paid(account?.plan) && account.installation_status === 'connected'
      const connected = enabled && (await online())
      if (!enabled)
        return res.json({enabled: false, connected: false, jobs: []})
      await expire()
      const jobs = (
        await db.query(
          `SELECT * FROM verification_jobs WHERE github_id=$1 AND installation_id=$2 AND repo=ANY($3::text[]) AND created_at>now()-interval '30 days' ORDER BY created_at DESC LIMIT 20`,
          [id, account.github_installation_id, account.selected_repos ?? []]
        )
      ).rows.map(publicJob)
      return res.json({enabled, connected, jobs})
    } catch {
      return res.sendStatus(503)
    }
  })
}
