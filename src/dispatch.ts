import {als} from './context'
import {evaluateBudgetMode} from './budget'
import {withTransaction} from './billing/ledger'

export async function dispatch(payload: any, send: (p: any) => Promise<any>) {
  const context = als.getStore()
  if (!context) {
    if (process.env.NODE_ENV === 'production') throw new Error('Missing operation context')
    return send(payload)
  }
  const meter = context.meter
  if (!meter) throw new Error('Operation not admitted')
  // Bound per-million token pricing, including fallbacks. Use bytes as a conservative
  // text token bound plus framing headroom, and prohibit per-request/image fees.
  const {hold, mode, reservation, period} = await withTransaction(async c => {
    const row = (
      await c.query(
        `SELECT u.plan,u.github_installation_id,u.installation_status,u.selected_repos,u.ai_budget_cap_usd,u.plan_expires_at,c.ai_spend_usd,c.ai_reserved_usd,c.last_reset_at::text as period
      FROM users u JOIN user_consumption c USING(github_id) WHERE github_id=$1 FOR UPDATE OF c`,
        [meter.id]
      )
    ).rows[0]
    if (!row || (row.plan !== 'free' && row.plan_expires_at && new Date(row.plan_expires_at) <= new Date()))
      throw new Error('Entitlement expired')
    const selection = Array.isArray(row.selected_repos) ? row.selected_repos : []
    const active = row.plan === 'free' ? selection.slice(0, 5) : selection
    if (
      row.plan !== meter.plan ||
      row.installation_status !== 'connected' ||
      Number(row.github_installation_id) !== meter.installationId ||
      !active.includes(meter.repoName) ||
      new Date(row.period).getTime() !== meter.period
    )
      throw new Error('Entitlement or repository selection changed')
    // Recover abandoned holds conservatively. An interrupted request might have been billed.
    if (Number(row.ai_reserved_usd) > 0) {
      const recovered = await c.query(
        `WITH abandoned AS (
        DELETE FROM ai_reservations WHERE github_id=$1 AND created_at<now()-interval '1 hour'
        RETURNING reserved,period_start
      ) UPDATE user_consumption SET ai_reserved_usd=ai_reserved_usd-(SELECT sum(reserved) FROM abandoned),
        ai_spend_usd=ai_spend_usd+coalesce((SELECT sum(reserved) FROM abandoned WHERE period_start=last_reset_at),0)
        WHERE github_id=$1 AND EXISTS(SELECT FROM abandoned) RETURNING ai_reserved_usd,ai_spend_usd`,
        [meter.id]
      )
      Object.assign(row, recovered.rows[0])
    }
    const policy = evaluateBudgetMode(
      row.plan,
      Number(row.ai_spend_usd) + Number(row.ai_reserved_usd),
      Number(row.ai_budget_cap_usd) || null
    )
    const estimate =
      (Buffer.byteLength(JSON.stringify(payload)) + 1024 + 4 * Number(payload.max_tokens || 4096)) / 1e6
    const hold = policy.remainingUsd >= estimate ? estimate : 0
    if (payload.tools && (row.plan === 'starter' || !policy.enableAgentTools || !hold))
      throw new Error('Tools unavailable in current mode')
    let reservation: string | undefined
    if (hold) {
      const booked = await c.query(
        `INSERT INTO ai_reservations(github_id,period_start,reserved) VALUES($1,$2,$3) RETURNING id`,
        [meter.id, row.period, hold]
      )
      reservation = booked.rows[0].id
      await c.query('UPDATE user_consumption SET ai_reserved_usd=ai_reserved_usd+$2 WHERE github_id=$1', [
        meter.id,
        hold
      ])
    }
    return {hold, mode: policy.mode, reservation, period: row.period}
  })
  const request = {...payload}
  if (!hold) {
    // Allow OPENROUTER_FREE_MODELS override while keeping openrouter/free as last fallback.
    const configuredFree = (process.env.OPENROUTER_FREE_MODELS || '')
      .split(',')
      .map(m => m.trim())
      .filter(Boolean)
    if (configuredFree.length > 0) {
      // OpenRouter enforces max 3 items in `models` (request.model + 2 fallbacks, or 3 total in models).
      const deduped = Array.from(new Set(configuredFree.filter(m => m !== 'openrouter/free')))
      const chain = [...deduped.slice(0, 2), 'openrouter/free']
      request.model = chain[0]
      request.models = chain.slice(1)
    } else {
      request.model = 'openrouter/free'
      delete request.models
    }
  } else if (mode === 'lite') {
    request.model =
      process.env.OPENROUTER_LITE_MODEL?.trim() ||
      process.env.OPENROUTER_PAID_MODEL?.trim() ||
      process.env.OPENROUTER_MODEL?.trim() ||
      request.model
    delete request.models
  }
  const providerCfg = {...payload.provider}
  if (!hold) {
    // Free-tier providers vary in optional parameter support; avoid 404s from strict param filtering.
    delete providerCfg.require_parameters
    delete providerCfg.order
    delete providerCfg.allow_fallbacks
    // Prevent free reasoning models from burning the full completion budget into empty content.
    if (process.env.OPENROUTER_FREE_DISABLE_REASONING !== 'false') {
      request.reasoning = {enabled: false}
    }
  } else {
    const orderRaw = process.env.OPENROUTER_PROVIDER_ORDER?.trim()
    if (orderRaw) {
      const providerOrder = orderRaw
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean)
      if (providerOrder.length > 0) {
        delete providerCfg.sort
        providerCfg.order = providerOrder
        providerCfg.allow_fallbacks = true
      }
    }
  }
  request.provider = {
    ...providerCfg,
    max_price: {prompt: hold ? 1 : 0, completion: hold ? 4 : 0, request: 0, image: 0}
  }
  let response: any
  try {
    response = await send(request)
    return response
  } finally {
    const usage = response?.usage
    const cost = Number.isFinite(usage?.cost) && usage.cost >= 0 ? usage.cost : response ? hold : 0
    const tokens = Number.isSafeInteger(usage?.total_tokens) ? Math.max(0, usage.total_tokens) : 0
    await withTransaction(async c => {
      // Lock order matches admission. Never settle a retried or abandoned reservation twice.
      await c.query('SELECT github_id FROM user_consumption WHERE github_id=$1 FOR UPDATE', [meter.id])
      if (reservation) {
        const removed = await c.query(
          'DELETE FROM ai_reservations WHERE id=$1 AND github_id=$2 RETURNING id',
          [reservation, meter.id]
        )
        if (!removed.rowCount) return
      }
      await c.query(
        `UPDATE user_consumption SET ai_reserved_usd=ai_reserved_usd-$2,
        ai_spend_usd=ai_spend_usd+CASE WHEN last_reset_at=$5 THEN $3::numeric ELSE 0 END,
        ai_tokens_monthly=ai_tokens_monthly+CASE WHEN last_reset_at=$5 THEN $4::bigint ELSE 0 END
        WHERE github_id=$1`,
        [meter.id, hold, cost, tokens, period]
      )
    })
    meter.cost += cost
    meter.tokens += tokens
    meter.model = response?.model || request.model
  }
}
