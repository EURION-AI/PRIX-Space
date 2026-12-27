import {z} from 'zod'
import {getSessionFromRequest} from '../auth/session'
import {db} from '../supabase'
import {currentAccount} from '../period'
import {verifyJobToken} from './actions'
import {authorize, externalChecks, overlay} from './github'
import {assess, evidence, phases, renderReport} from './evidence'
import {
  cancel,
  Denied,
  expire,
  online,
  paid,
  publicJob,
  renew,
  settle,
  type Job
} from './queue'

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

const callbackBody = z.strictObject({
  id: z.uuid(),
  step: z.enum(phases).default('preparing'),
  action: z.enum(['config', 'heartbeat', 'finish', 'abort']),
  evidence: evidence.optional()
})

export function registerVerification(router: any) {
  /**
   * GitHub Actions per-job callback endpoint.
   * Authenticated strictly by a short-lived HMAC token scoped to one
   * (jobId, lease, repositoryId). No global worker secret is exposed.
   */
  router.post('/verification/callback', async (req: any, res: any) => {
    const authHeader =
      typeof req.headers?.authorization === 'string'
        ? req.headers.authorization
        : ''
    const rawToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length)
      : ''
    const claims = verifyJobToken(rawToken)
    if (!claims) return res.sendStatus(403)
    res.setHeader('Cache-Control', 'no-store')

    const parsed = callbackBody.safeParse(req.body)
    if (!parsed.success) return res.sendStatus(400)
    const m = parsed.data
    if (m.id !== claims.jobId) return res.sendStatus(403)

    try {
      const j = await renew(claims.jobId, claims.lease, m.step)
      if (!j || Number(j.repository_id) !== claims.repositoryId) {
        return res.sendStatus(409)
      }
      try {
        const {api, repo, pr} = await authorize(j)
        if (m.action === 'config') {
          const items = await overlay(j, api, repo)
          return res.json({
            id: j.id,
            baseline: j.baseline,
            candidate: j.candidate,
            deadline: j.deadline,
            policy: {
              runner: j.policy.runner,
              build: j.policy.build,
              types: j.policy.types,
              install: j.policy.install,
              tests: j.policy.tests,
              focus: j.policy.focus,
              coverage: j.policy.coverage
            },
            overlay: items
          })
        }
        if (m.action === 'abort') {
          const done = await settle(j, 'partial', 'unavailable')
          if (done)
            await publish(
              done,
              'PRIX verification incomplete. The GitHub Actions runner aborted or dependencies were unavailable. Check the workflow logs and dashboard before retrying.'
            )
          return res.json({ok: true})
        }
        if (m.action === 'heartbeat') {
          return res.json({ok: true})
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
        return res.json({
          enabled: false,
          connected: false,
          mode: 'github-actions',
          jobs: []
        })
      await expire()
      const jobs = (
        await db.query(
          `SELECT * FROM verification_jobs WHERE github_id=$1 AND installation_id=$2 AND repo=ANY($3::text[]) AND created_at>now()-interval '30 days' ORDER BY created_at DESC LIMIT 20`,
          [id, account.github_installation_id, account.selected_repos ?? []]
        )
      ).rows.map(publicJob)
      return res.json({enabled, connected, mode: 'github-actions', jobs})
    } catch {
      return res.sendStatus(503)
    }
  })
}
