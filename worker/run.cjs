// Standalone controller on a dedicated Linux Docker host. Never run in the API container.
const {compare, imageId} = require('./sandbox.cjs')
const {setTimeout: wait} = require('node:timers/promises')
const endpoint = new URL(
  '/api/verification/worker',
  process.env.PRIX_API_ORIGIN
)
const token = process.env.PRIX_WORKER_TOKEN
if (
  !token ||
  token.length < 32 ||
  (endpoint.protocol !== 'https:' && endpoint.hostname !== '127.0.0.1')
)
  throw Error('Configure HTTPS and a dedicated worker token')
async function post(body) {
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + token
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(35000)
  })
  if (!response.ok) throw Error(String(response.status))
  return response.headers
    .get('content-type')
    ?.includes('application/octet-stream')
    ? Buffer.from(await response.arrayBuffer())
    : response.json()
}
async function tick() {
  const image = await imageId()
  const job = await post({action: 'claim'})
  if (!job) return false
  const {id, lease, policy} = job
  const stop = new AbortController()
  const signal = AbortSignal.any([
    stop.signal,
    AbortSignal.timeout(
      Math.max(1, Math.min(600000, Date.parse(job.deadline) - Date.now()))
    )
  ])
  let step = 'preparing',
    pending = false
  const send = (action, extra) => post({id, lease, step, action, ...extra})
  const timer = setInterval(async () => {
    if (pending) return
    pending = true
    try {
      await send('heartbeat')
    } catch {
      stop.abort()
    } finally {
      pending = false
    }
  }, 15000)
  try {
    const overlay = await send('overlay')
    const baseline = await send('baseline')
    const candidate = await send('candidate')
    const evidence = await compare(
      image,
      policy,
      {baseline, candidate, overlay},
      async next => {
        step = next
        await send('heartbeat')
      },
      signal
    )
    step = 'reporting'
    await send('finish', {evidence})
  } catch (e) {
    if (!stop.signal.aborted && e.message !== '409' && e.message !== '503')
      await send('abort').catch(() => {})
  } finally {
    clearInterval(timer)
  }
  return true
}
if (require.main === module)
  (async () => {
    do {
      try {
        if (!(await tick())) await wait(5000)
      } catch {
        console.error('Verification control plane unavailable')
        if (process.argv.includes('--once')) {
          process.exitCode = 1
          return
        }
        await wait(10000)
      }
    } while (!process.argv.includes('--once'))
  })()
module.exports = {tick}
