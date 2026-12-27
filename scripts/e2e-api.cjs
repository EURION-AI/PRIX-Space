// Local-only test server. Never connects to DATABASE_URL or external providers.
const {PGlite} = require('../.jest-cache/browser-deps/node_modules/@electric-sql/pglite')
const {readFileSync, readdirSync} = require('node:fs')
const express = require('express')
const {Mutex} = require('async-mutex')
Object.assign(process.env, {
  NODE_ENV: 'test',
  API_BASE_URL: 'https://provider.invalid/v1',
  OPENROUTER_API_KEY: 'fixture-only',
  RETRIES: '0',
  PRIX_WORKER_TOKEN: 'fixture-private-worker-credential-only',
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
const owner = {id: 777, type:'User', login: 'demo', email: 'demo@example.invalid'}
const repo = {id: 11, owner, full_name: 'demo/widgets', name: 'widgets', private: false}
const fixtureApi = {
  repos: {
    get:async()=>({data:{...repo,default_branch:'main'}}),
    getCommit:async()=>({data:{sha:'base',commit:{tree:{sha:'tree'}}}})
  },
  git: {
    getTree:async()=>({data:{tree:[]}}),
    createTree:async({tree,base_tree})=>{
      if(base_tree!=='tree'||tree.length!==1||tree[0].path!=='.prix.yml'||!tree[0].content.includes('auto_review: false'))throw Error()
      return {data:{sha:'config-tree'}}
    },
    createCommit:async()=>({data:{sha:'config-commit'}}),
    createRef:async({ref})=>{if(!ref.startsWith('refs/heads/prix/config-'))throw Error()}
  },
  pulls:{
    list:async()=>({data:[]}),
    create:async({draft,base})=>{
      if(!draft||base!=='main')throw Error()
      return {data:{html_url:'https://github.com/demo/widgets/pull/12'}}
    }
  }
}
const sandboxRepo={id:71,owner:{id:101,type:'User',login:'tester'},full_name:'tester/one',private:false}
const sandboxApi={
  repos:{getCollaboratorPermissionLevel:async()=>({data:{permission:'write',user:{id:101}}}),getCombinedStatusForRef:async()=>({data:{total_count:0,statuses:[]}})},
  checks:{listForRef:async()=>({data:{total_count:1,check_runs:[{name:'build',conclusion:'success'}]}})},
  pulls:{get:async({pull_number})=>({data:{number:pull_number,changed_files:1,state:'open',mergeable:true,base:{repo:sandboxRepo,sha:'a'.repeat(40)},head:{sha:'b'.repeat(40)}}}),listFiles:async()=>({data:[{filename:'value.js',status:'modified'}]})},
  git:{getTree:async()=>({data:{tree:[{path:'value.test.js'}]}})},
  issues:{createComment:async({body})=>{if(!body.includes('queued'))console.error('Unexpected verification response',body);return {data:{id:55}}},updateComment:async()=>({})}
}
require('../.jest-cache/compiled/src/mount').createInstallationOctokit=async id=>({octokit:id===142?sandboxApi:fixtureApi,token:'fixture'})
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
const providerCalls=[]
global.fetch = async (url, options) => {
  const path = new URL(url).pathname
  if(path.startsWith('/repos/tester/one/tarball/'))return new Response(null,{status:302,headers:{location:'https://codeload.github.com/fixture/'+path.split('/').pop()}})
  if(path.startsWith('/fixture/')){
    if(options.headers?.Authorization)throw Error('Credential leak')
    const {fixture}=require('./test-sandbox.cjs')
    return new Response(fixture({'value.js':'module.exports='+(path.endsWith('a')?'1':'2'),'value.test.js':"require('node:test')('value',()=>require('node:assert/strict').equal(require('./value'),2))"}))
  }
  if (path==='/v1/chat/completions'){
    providerCalls.push(JSON.parse(options.body))
    const code="import {sum} from './sum'; test('addition',()=>expect(sum(2,3)).toBe(5))"
    return Response.json({model:'fixture',usage:{total_tokens:43,cost:0},choices:[{message:{content:JSON.stringify({code})}}]})
  }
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
    .filter(file => /^00[0345678]_|_(test_generation_admission|verification_jobs)\.sql$/.test(file))
    .sort())
    await pg.exec(readFileSync('supabase/migrations/' + file, 'utf8'))
  await pg.exec(readFileSync('supabase/tests/entitlements.sql', 'utf8'))
  await pg.exec(readFileSync('supabase/tests/verification.sql','utf8'))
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
  ctx.payload.issue={number:12}
  const listeners={}
  const app={on:(event,handler)=>{listeners[event]=handler},onAny(){},log:{info(){},warn:console.warn,error:console.error}}
  require('../.jest-cache/compiled/index').default(app,{})
  const comments=[]
  const head=[{path:'sum.ts',mode:'100644',sha:'sum',size:80},{path:'jest.config.js',mode:'100644',size:1,sha:'jest'}]
  const event={
    name:'issue_comment',repo:()=>({owner:'tester',repo:'one'}),
    payload:{...ctx.payload,action:'created',issue:{number:12,pull_request:{}},comment:{id:1,user:{id:101,login:'tester'},body:'!prix test --edge-cases'}},
    octokit:{
      repos:{getCollaboratorPermissionLevel:async()=>({data:{permission:'admin',user:{id:101}}})},
      pulls:{get:async()=>({data:{state:'open',head:{sha:'head'},base:{sha:'base'}}}),listFiles:async()=>({data:[{filename:'sum.ts',sha:'sum',patch:'+return a+b'}]})},
      git:{getTree:async({tree_sha})=>({data:{tree:tree_sha==='base'?[]:head}}),getBlob:async()=>({data:{content:Buffer.from('export const sum=(a,b)=>a+b').toString('base64')}})},
      issues:{createComment:async({body})=>comments.push(body)}
    }
  }
  await Promise.all([listeners.issue_comment(event),listeners.issue_comment(event)])
  assert.equal(comments.length,1,JSON.stringify(comments))
  assert.match(comments[0],/sum.prix.test.ts/)
  assert.equal(providerCalls.length,1)
  assert.equal(JSON.parse(providerCalls[0].messages[1].content).mode,'--edge-cases')
  assert.equal(providerCalls[0].provider.max_price.request,0)
  assert.equal((await db.query('SELECT tokens_used FROM audit_logs WHERE test_comment_id=1')).rows[0].tokens_used,43)
  console.log('PASS webhook, parser, GitHub context, AI dispatch, usage and proposal delivery')
  const policy='review: {enabled: false}\nfeatures: {merge_resolution: false, test_generation: false, ci_analysis: false}'
  const bases=[]
  const gated={...event,octokit:{...event.octokit,git:{
    getTree:async({tree_sha})=>{
      bases.push(tree_sha)
      return {data:{tree:[{mode:'100644',path:'.prix.yml',sha:'settings'}]}}
    },
    getBlob:async()=>({data:{encoding:'base64',content:Buffer.from(policy).toString('base64')}})
  }}}
  for(const command of ['test','ci','merge']){
    await listeners.issue_comment({...gated,payload:{...event.payload,comment:{...event.payload.comment,id:22,body:'!prix '+command}}})
    assert.match(comments.at(-1),/disabled/)
  }
  const auto=Object.keys(listeners).find(k=>k.includes('pull_request.opened'))
  await listeners[auto]({...gated,name:'pull_request',log:app.log,payload:{...ctx.payload,action:'opened',pull_request:{id:7,number:12,base:{sha:'base'},head:{sha:'head'}}}})
  assert.deepEqual(bases,['base','base','base','base'])
  assert.equal((await account()).prs_reviewed_monthly,0)
  assert.equal(providerCalls.length,1)
  console.log('PASS base configuration gates review, test, CI and merge webhooks before quota')
  const generate = id => task(()=>admit(ctx,'fix',false,'free',id))
  const attempts=await Promise.allSettled([generate(2),generate(2),generate(2)])
  assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1)
  assert.equal((await account()).auto_prs_monthly,2)
  await generate(3)
  await assert.rejects(generate(4),/Limit/)
  assert.equal((await db.query("SELECT id FROM audit_logs WHERE operation_type='test'")).rows.length,3)
  console.log('PASS test request deduplication, shared fix quota and rollback')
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
  const queue=require('../.jest-cache/compiled/src/verification/queue')
  await db.query(`UPDATE users SET selected_repos='["tester/one"]',github_installation_id=142 WHERE github_id=101`)
  const job={github_id:101,installation_id:142,repository_id:71,actor:'tester',actor_id:101,repo:'tester/one',pr:77,request_id:888,baseline:'a'.repeat(40),candidate:'b'.repeat(40),scope:'full',policy:{runner:'node',tests:[],flags:[],focus:[]}}
  await assert.rejects(queue.enqueue(job,false),/offline/)
  await queue.claim()
  await db.query('UPDATE user_consumption SET monthly_grand_total=1499 WHERE github_id=101')
  const [one,duplicate]=await Promise.all([queue.enqueue(job,false),queue.enqueue(job,false)])
  const id=(one||duplicate).id
  assert.equal([one,duplicate].filter(Boolean).length,1)
  assert.equal((await account()).monthly_grand_total,1500)
  await assert.rejects(queue.enqueue({...job,pr:88,request_id:889},false),/eligible/)
  await db.query('UPDATE verification_jobs SET report_id=12 WHERE id=$1',[id])
  const lease=await queue.claim()
  assert.equal(lease.id,id)
  assert.equal(await queue.claim(),undefined)
  await db.query("UPDATE verification_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",[id])
  const retry=await queue.claim()
  assert.equal(retry.attempts,2)
  assert.equal(await queue.settle(lease,'completed','finished'),undefined)
  assert.equal(await queue.cancel(777,id),undefined)
  assert.equal((await queue.cancel(101,id)).state,'cancelled')
  assert.equal(await queue.renew(id,retry.lease,'baseline'),undefined)
  await db.query('UPDATE user_consumption SET monthly_grand_total=100 WHERE github_id=101')
  const old=await queue.enqueue({...job,pr:78,request_id:890},false)
  const current=async()=>({base:{sha:job.baseline},head:{sha:job.candidate},state:'open'})
  await queue.invalidateVerification(71,78,current)
  const state=async id=>(await db.query('SELECT state FROM verification_jobs WHERE id=$1',[id])).rows[0].state
  assert.equal(await state(old.id),'queued')
  await queue.invalidateVerification(71,78,async()=>({...await current(),head:{sha:'c'.repeat(40)}}))
  assert.equal(await state(old.id),'stale')
  const late=await queue.enqueue({...job,pr:78,request_id:891},false)
  await db.query("UPDATE verification_jobs SET deadline=now()-interval '1 second' WHERE id=$1",[late.id])
  await queue.expire()
  assert.equal(await state(late.id),'partial')
  for(const pr of [91,92]){
    await listeners.issue_comment({...event,octokit:sandboxApi,payload:{...event.payload,repository:sandboxRepo,installation:{id:142},issue:{number:pr,pull_request:{}},comment:{...event.payload.comment,id:1000+pr,body:'!prix verify --full'}}})
  }
  assert.equal((await account()).monthly_grand_total,104)
  console.log('PASS worker admission, last operation, duplicate delivery, recovery, stale leases, cancellation and authorization')
}
