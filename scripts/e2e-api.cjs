// Local-only test server. Never connects to DATABASE_URL or external providers.
const {PGlite} = require('../.jest-cache/browser-deps/node_modules/@electric-sql/pglite')
const {readFileSync, readdirSync} = require('node:fs')
const express = require('express')
const {Mutex} = require('async-mutex')
Object.assign(process.env, {
  NODE_ENV: 'test',
  SESSION_SECRET: 'only-for-local-browser-fixtures-123456',
  APP_URL: 'http://127.0.0.1:3438',
  PRIX_API_SECRET: 'local-proxy',
  GITHUB_CLIENT_ID: 'local',
  GITHUB_CLIENT_SECRET: 'test',
  GITHUB_APP_NAME: 'fixture-app',
  RAZORPAY_KEY_ID: 'local',
  RAZORPAY_KEY_SECRET: 'local-payment',
  RAZORPAY_WEBHOOK_SECRET: 'local-webhook',
  PAYPAL_SANDBOX: 'true',
  PAYPAL_CLIENT_ID: 'local',
  PAYPAL_CLIENT_SECRET: 'test',
  PAYPAL_WEBHOOK_ID: 'WH',
  APP_ID: '',
  PRIVATE_KEY: '',
  DATABASE_URL: ''
})
const {db} = require('../.jest-cache/compiled/src/supabase')
const {registerPrixApiRoutes} = require('../.jest-cache/compiled/src/routes/api')
const owner = {id: 777, login: 'demo', email: 'demo@example.invalid'}
const repo = {id: 11, owner, full_name: 'demo/widgets', name: 'widgets', private: false}
const end = Math.floor(Date.now() / 1000) + 864000
const ppOwner = {id: 888, login: 'buyer', email: 'buyer@example.invalid'}
const ppOrder = {
  id: 'ORDER',
  status: 'APPROVED',
  purchase_units: [
    {
      amount: {currency_code: 'USD', value: '3.00'},
      custom_id: JSON.stringify({upgrade: 'starter_to_pro', userId: 888})
    }
  ]
}
const responses = {
  '/v1/oauth2/token': {access_token: 'test', expires_in: 1800},
  '/v1/catalogs/products': {id: 'PROD'},
  '/v1/billing/plans': {id: 'P-TEST'},
  '/v1/billing/subscriptions': {
    id: 'I-TEST',
    links: [{rel: 'approve', href: 'https://www.sandbox.paypal.com/approval'}]
  },
  '/v1/billing/subscriptions/I-TEST': {
    id: 'I-TEST',
    plan_id: 'P-TEST',
    custom_id: JSON.stringify({userId: 888}),
    status: 'ACTIVE',
    billing_info: {next_billing_time: new Date(end * 1000).toISOString()}
  },
  '/v1/notifications/verify-webhook-signature': {verification_status: 'SUCCESS'},
  '/v2/checkout/orders': {
    id: 'ORDER',
    links: [{rel: 'approve', href: 'https://www.sandbox.paypal.com/order'}]
  },
  '/v2/checkout/orders/ORDER': ppOrder,
  '/v2/checkout/orders/ORDER/capture': {
    status: 'COMPLETED',
    purchase_units: [
      {payments: {captures: [{id: 'CAP', status: 'COMPLETED', amount: ppOrder.purchase_units[0].amount}]}}
    ]
  },
  '/login/oauth/access_token': {access_token: 'test', expires_in: 1800},
  '/user': owner,
  '/user/repos': [repo],
  '/user/installations': {installations: [{id: 42, account: owner, app_slug: 'fixture-app'}]},
  '/user/installations/42/repositories': {repositories: [repo]},
  '/v1/plans': {id: 'plan_test'},
  '/v1/subscriptions': {id: 'sub_test'},
  '/v1/subscriptions/sub_test': {
    id: 'sub_test',
    plan_id: 'plan_test',
    notes: {userId: '777'},
    current_end: end,
    status: 'active'
  },
  '/v1/payments/pay_test': {id: 'pay_test', amount: 299, currency: 'USD', status: 'captured'},
  '/v1/subscriptions/sub_test/pause': {},
  '/v1/subscriptions/sub_test/resume': {},
  '/v1/subscriptions/sub_test/cancel': {}
}
global.fetch = async (url, options) => {
  const path = new URL(url).pathname
  if (path === '/login/oauth/access_token' && JSON.parse(options.body).code === 'buyer')
    return Response.json({access_token: 'buyer', expires_in: 1800})
  if (path === '/user' && options.headers.Authorization === 'Bearer buyer') return Response.json(ppOwner)
  if (!Object.hasOwn(responses, path)) throw new Error('Unexpected provider route ' + path)
  return Response.json(responses[path])
}
async function start() {
  const pg = new PGlite()
  await pg.exec('create role anon;create role authenticated;create role service_role;')
  for (const file of readdirSync('supabase/migrations')
    .filter(file => /^00[034567]_/.test(file))
    .sort())
    await pg.exec(readFileSync('supabase/migrations/' + file, 'utf8'))
  await pg.exec(readFileSync('supabase/tests/entitlements.sql', 'utf8'))
  const mutex = new Mutex()
  async function query(sql, args = []) {
    const result = await pg.query(sql, args)
    return {rows: result.rows, rowCount: result.rows.length || result.affectedRows}
  }
  db.query = (...args) => mutex.runExclusive(() => query(...args))
  db.getPool = () => ({connect: async () => ({release: await mutex.acquire(), query})})
  await testUsage()
  await db.query("INSERT INTO users(id,github_id,username) VALUES('buyer',888,'buyer')")
  await db.query("INSERT INTO affiliate_users(id,github_id,username,affiliate_code) VALUES('buyer',888,'buyer','fixture')")
  await db.query(`INSERT INTO referrals(id,affiliate_id,referred_username,referred_ip_hash)
    SELECT 'ref_'||i,'buyer','user_'||i,'hash_'||i FROM generate_series(1,101) i`)
  const app = express()
  const router = express.Router()
  registerPrixApiRoutes(router, console)
  app.use('/api', router)
  app.listen(3439, '127.0.0.1', () => console.log('fixture ready'))
}
start().catch(e => {
  console.error(e.message, e.detail, e.position, e.stack?.split('\n').slice(1, 4))
  process.exit(1)
})

async function testUsage() {
  const assert = require('node:assert/strict')
  const {admit, logAuditCompletion} = require('../.jest-cache/compiled/src/eligibility')
  const {dispatch} = require('../.jest-cache/compiled/src/dispatch')
  const {als} = require('../.jest-cache/compiled/src/context')
  const ctx = {
    payload: {
      repository: {owner: {id: 101, type: 'User'}, full_name: 'tester/one', private: false},
      installation: {id: 42}
    }
  }
  await db.query(`INSERT INTO users(id,username,github_id,github_installation_id,installation_status,selected_repos)
   VALUES('fixture','tester',101,42,'connected','["tester/one"]')`)
  const task = fn => als.run({probotContext: ctx, octokit: {}, repo: {owner: 'tester', repo: 'one'}}, fn)
  const account = async () => (await db.query('SELECT * FROM user_consumption WHERE github_id=101')).rows[0]
  const attempt = async () => task(() => admit(ctx, 'review'))
  await db.query('UPDATE user_consumption SET prs_reviewed_monthly=14 WHERE github_id=101')
  const requests = await Promise.allSettled(Array.from({length: 6}, attempt))
  assert.equal(requests.filter(x => x.status === 'fulfilled').length, 1, requests[0].reason?.message)
  assert.equal((await account()).prs_reviewed_monthly, 15)
  await db.query(
    "UPDATE users SET plan='pro_plus',plan_started_at=now(),plan_expires_at=now()+interval '1 month',ai_budget_cap_usd=1 WHERE github_id=101"
  )
  await task(async () => {
    await admit(ctx, 'review', true)
    assert.equal((await account()).prs_reviewed_monthly, 1)
    const send = async () => ({usage: {total_tokens: 16, cost: 0.00012}, model: 'fixture'})
    await Promise.all([dispatch({model: 'a'}, send), dispatch({model: 'b'}, send)])
    await logAuditCompletion(101, 'tester/one', 12, {costUsd: 0.00024, tokensUsed: 32})
    const settled = await account()
    assert.equal(Number(settled.ai_spend_usd), 0.00024)
    assert.equal(Number(settled.ai_reserved_usd), 0)
    assert.equal(Number(settled.ai_tokens_monthly), 32)
    assert.equal(settled.prs_reviewed_monthly, 1)
    await db.query("UPDATE users SET selected_repos='[]' WHERE github_id=101")
    await assert.rejects(dispatch({model: 'a'}, send), /entitlement|selection/i)
  })
  console.log('PASS SQL admission, monthly reset, parallel spend, audit and mid-run deselection')
}
