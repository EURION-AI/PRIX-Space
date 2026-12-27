import {db} from '../supabase'
import {withTransaction} from '../billing/ledger'
import {verifyEligibility} from '../eligibility'
import type {Policy} from './evidence'
export type RequestJob = {
  github_id: number
  repository_id: number
  installation_id: number
  actor_id: number
  actor: string
  request_id: number
  pr: number
  repo: string
  baseline: string
  candidate: string
  scope: 'focused' | 'full'
  policy: Policy
}
export type Job = RequestJob & {
  id: string
  plan: string
  lease: string
  step: string
  report_id?: number
  state: string
  deadline: string
  attempts: number
  created_at: string
  updated_at: string
  published: boolean
  result: any
}
export class Denied extends Error {}
export async function invalidateVerification(
  repo: number,
  pr: number,
  current: () => Promise<{
    base: {sha: string}
    head: {sha: string}
    state: string
  }>
) {
  const {rows} = await db.query(
    `SELECT id FROM verification_jobs WHERE repository_id=$1 AND pr=$2 AND state NOT IN ('stale','cancelled')`,
    [repo, pr]
  )
  if (!rows.length) return
  const latest = await current()
  await db.query(
    `UPDATE verification_jobs SET state='stale',step='revision-changed',result=null,lease=null,updated_at=now()
 WHERE repository_id=$1 AND pr=$2 AND (baseline<>$3 OR candidate<>$4 OR $5) AND state NOT IN ('stale','cancelled') AND id=ANY($6::uuid[])`,
    [
      repo,
      pr,
      latest.base.sha,
      latest.head.sha,
      latest.state === 'closed',
      rows.map(r => r.id)
    ]
  )
}
export const paid = (plan: string) => ['pro', 'pro_plus', 'team'].includes(plan)
export async function online() {
  if ((process.env.PRIX_WORKER_TOKEN?.length ?? 0) < 32) return false
  return !!(
    await db.query(
      "SELECT 1 FROM verification_workers WHERE seen_at>now()-interval '45 seconds'"
    )
  ).rows.length
}
export async function enqueue(input: RequestJob, isPrivate: boolean) {
  if (!(await online()))
    throw new Denied('Verification worker offline. No operation used.')
  await expire()
  return withTransaction(async c => {
    const d = await verifyEligibility(
      input.github_id,
      input.repo,
      isPrivate,
      'fix',
      c,
      true,
      input.installation_id
    )
    const existing = await c.query(
      'SELECT id FROM verification_jobs WHERE request_id=$1',
      [input.request_id]
    )
    if (existing.rows.length) return null
    if (!paid(d.plan) || !d.eligible)
      throw new Denied(
        'Verification needs an eligible Pro, Pro+ or Team account with an available operation.'
      )
    const {rows} = await c.query(
      `INSERT INTO verification_jobs
 (github_id,installation_id,repository_id,repo,pr,actor_id,actor,request_id,baseline,candidate,scope,policy,plan)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING *`,
      [
        input.github_id,
        input.installation_id,
        input.repository_id,
        input.repo,
        input.pr,
        input.actor_id,
        input.actor,
        input.request_id,
        input.baseline,
        input.candidate,
        input.scope,
        JSON.stringify(input.policy),
        d.plan
      ]
    )
    if (!rows.length)
      throw new Denied(
        'Verification already in progress for this PR. No additional operation used.'
      )
    const updated = await c.query(
      'UPDATE user_consumption SET monthly_grand_total=monthly_grand_total+1 WHERE github_id=$1 AND monthly_grand_total<$2 RETURNING github_id',
      [input.github_id, d.usageLimit]
    )
    if (!updated.rows.length)
      throw new Denied('Verification allowance exhausted.')
    return rows[0] as Job
  })
}
export async function expire() {
  await db.query(`UPDATE verification_jobs SET state='partial',step='timeout',updated_at=now(),lease=null
 WHERE state IN ('queued','running') AND (deadline<=now() OR (attempts>=2 AND lease_until<=now()))`)
}
export async function claim() {
  await db.query(
    'INSERT INTO verification_workers(singleton) VALUES(true) ON CONFLICT(singleton) DO UPDATE SET seen_at=now()'
  )
  await expire()
  await db.query(
    "DELETE FROM verification_jobs WHERE created_at<now()-interval '30 days'"
  )
  return (
    await db.query(`WITH next AS (
 SELECT id FROM verification_jobs WHERE (state='queued' OR (state='running' AND lease_until<=now()))
 AND (report_id IS NOT NULL OR created_at<now()-interval '30 seconds')
 AND attempts<2 AND deadline>now() ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
 UPDATE verification_jobs j SET state='running',step='preparing',lease=gen_random_uuid(),
 attempts=attempts+1,lease_until=now()+interval '60 seconds',updated_at=now()
 FROM next WHERE next.id=j.id RETURNING j.*`)
  ).rows[0] as Job | undefined
}
export async function renew(id: string, lease: string, step: string) {
  return (
    await db.query(
      `UPDATE verification_jobs SET step=$3,lease_until=now()+interval '60 seconds',updated_at=now()
 WHERE id=$1 AND lease=$2 AND state='running' AND deadline>now() AND lease_until>now() RETURNING *`,
      [id, lease, step]
    )
  ).rows[0] as Job | undefined
}
export async function settle(
  j: Job,
  state: string,
  step: string,
  result?: unknown
) {
  return (
    await db.query(
      `UPDATE verification_jobs SET state=$3,step=$4,result=$5,updated_at=now(),lease=null
 WHERE id=$1 AND lease=$2 AND state='running' AND deadline>now() AND lease_until>now() RETURNING *`,
      [j.id, j.lease, state, step, JSON.stringify(result ?? null)]
    )
  ).rows[0] as Job | undefined
}
export async function cancel(owner: number, id: string) {
  return (
    await db.query(
      `UPDATE verification_jobs SET state='cancelled',step='cancelled',updated_at=now(),lease=null
 WHERE github_id=$1 AND id=$2 AND state IN ('queued','running') RETURNING *`,
      [owner, id]
    )
  ).rows[0] as Job | undefined
}
export function publicJob(j: Job) {
  return {
    id: j.id,
    repo: j.repo,
    pr: j.pr,
    scope: j.scope,
    state: j.state,
    step: j.step,
    attempts: j.attempts,
    created: j.created_at,
    updated: j.updated_at,
    deadline: j.deadline,
    baseline: j.baseline,
    candidate: j.candidate,
    inputs: j.policy.inputs,
    runner: j.policy.runner,
    result: j.result,
    published: j.published
  }
}
