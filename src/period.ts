import {db} from './supabase'
import {applyPlanExpiry} from './billing/ledger'

// A paid period is anchored by its settled payment. Free usage resets at UTC month boundaries.
export function periodStart(row: any, now: Date) {
  const paid = row.plan !== 'free' && row.plan_started_at && new Date(row.plan_started_at)
  return paid || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
}

export async function currentAccount(id: number, executor: any = db, lock = false) {
  // Read counters in a new READ COMMITTED statement after any competing admission commits.
  if (lock) await executor.query('SELECT github_id FROM users WHERE github_id=$1 FOR UPDATE', [id])
  const select = `SELECT u.*, (SELECT CASE WHEN u.renewal_switch_status = 'scheduled' AND scheduled_plan IS NOT NULL THEN scheduled_plan ELSE plan END FROM billing_checkouts WHERE provider=u.subscription_provider AND external_id=u.subscription_id AND kind='subscription' AND status='paid') AS renewal_plan,c.last_reset_at,c.last_daily_reset,c.prs_reviewed_monthly,c.prs_reviewed_daily,
    c.issues_planned_monthly,c.auto_prs_monthly,c.monthly_grand_total,c.ai_spend_usd,c.ai_reserved_usd
    FROM users u LEFT JOIN user_consumption c ON c.github_id=u.github_id WHERE u.github_id=$1`
  let row = (await executor.query(select, [id])).rows[0]
  if (!row) return null
  const now = new Date()
  if (row.plan !== 'free' && row.plan_expires_at && new Date(row.plan_expires_at) <= now) {
    await applyPlanExpiry(id, row.queued_plan, executor)
    row = (await executor.query(select, [id])).rows[0]
  }
  const start = periodStart(row, now)
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  if (new Date(row.last_reset_at || 0) < start || new Date(row.last_daily_reset || 0) < today) {
    const res = await executor.query(
      `UPDATE user_consumption SET
      prs_reviewed_monthly=CASE WHEN last_reset_at<$2 THEN 0 ELSE prs_reviewed_monthly END,
      auto_prs_monthly=CASE WHEN last_reset_at<$2 THEN 0 ELSE auto_prs_monthly END,
      issues_planned_monthly=CASE WHEN last_reset_at<$2 THEN 0 ELSE issues_planned_monthly END,
      monthly_grand_total=CASE WHEN last_reset_at<$2 THEN 0 ELSE monthly_grand_total END,
      ai_spend_usd=CASE WHEN last_reset_at<$2 THEN 0 ELSE ai_spend_usd END,
      ai_tokens_monthly=CASE WHEN last_reset_at<$2 THEN 0 ELSE ai_tokens_monthly END,
      last_reset_at=CASE WHEN last_reset_at<$2 THEN now() ELSE last_reset_at END,
      prs_reviewed_daily=CASE WHEN last_daily_reset<$3 THEN 0 ELSE prs_reviewed_daily END,
      last_daily_reset=now()
      WHERE github_id=$1 AND (last_reset_at<$2 OR last_daily_reset<$3) RETURNING *`,
      [id, start, today]
    )
    if (!res.rows[0]) return (await executor.query(select, [id])).rows[0]
    Object.assign(row, res.rows[0])
  }
  return row
}
