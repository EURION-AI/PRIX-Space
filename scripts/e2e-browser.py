# Requires Python Playwright and a local Chrome installation. Run from backend root.
import os, subprocess, time, urllib.request, urllib.parse, hashlib, hmac, json
from pathlib import Path
from playwright.sync_api import sync_playwright
root=Path.cwd()
front=Path(os.getenv('PRIX_FRONTEND_DIR',root.parent/'prix-frontend-old'))
site='http://127.0.0.1:3438'
api='http://127.0.0.1:3439'
def ready(proc,url):
    for _ in range(100):
        if proc.poll() is not None: raise RuntimeError('server exited')
        try:
            with urllib.request.urlopen(url,timeout=1) as response:
                if response.status==200:return
        except OSError:time.sleep(.15)
    raise RuntimeError('startup timeout')
def test(browser):
    ctx=browser.new_context()
    page=ctx.new_page()
    page.set_default_timeout(5000)
    page.on('response',lambda r: print(urllib.parse.urlsplit(r.url).path,r.status) if '/api/' in r.url else None)
    page.on('pageerror',lambda err:print('page error',str(err)[:160]))
    page.route('**/*',lambda route:route.continue_() if route.request.url.startswith(site+'/') else route.abort())
    def post(path,data,status=200):
        r=ctx.request.post(site+'/api/'+path,data=data,headers={'Origin':site})
        assert r.status==status,(path,r.status,r.text()[:150])
        return r.json()
    def profile():return ctx.request.get(site+'/api/auth/user').json()['user']
    assert ctx.request.get(site+'/api/auth/user').status==401
    auth=ctx.request.get(site+'/api/auth/github').json()
    state=urllib.parse.parse_qs(urllib.parse.urlparse(auth['url']).query)['state'][0]
    page.goto(site+'/api/auth/callback?code=fake&state='+urllib.parse.quote(state))

    page.get_by_text('demo/widgets',exact=True).first.wait_for()
    assert profile()['plan']=='free'
    page.get_by_role('button',name='Enable PRIX').first.click()
    page.get_by_role('button',name='Disable',exact=True).first.wait_for()
    assert profile()['selectedRepos']==['demo/widgets']
    print('PASS OAuth callback, signed cookies, discovery and selection')
    page.get_by_role('button',name='Configure PRIX').click()
    editor=page.get_by_label('.prix.yml',exact=True)
    editor.fill('review: {bogus: true}')
    page.get_by_role('button',name='Validate',exact=True).click()
    page.get_by_role('alert').filter(has_text='bogus').wait_for()
    editor.fill('review:\n  auto_review: false')
    page.get_by_role('button',name='Validate',exact=True).click()
    page.get_by_text('Effective settings',exact=True).wait_for()
    page.get_by_role('button',name='Open draft PR').click()
    assert page.get_by_role('link',name='View draft pull request').get_attribute('href')=='https://github.com/demo/widgets/pull/12'
    page.get_by_role('button',name='Close',exact=True).click()
    post('github/config',dict(repo='demo/widgets',repositoryId=1234,action='read'),403)
    post('github/config',dict(repo='demo/widgets',repositoryId=11,action='propose',text='rules: []',baseSha='old'),409)
    print('PASS dashboard config validation, draft PR, ownership and stale base guards')
    post('razorpay/checkout',dict(plan='starter',region='JP'),409)
    order=post('razorpay/checkout',dict(plan='starter',region='US'))
    assert order['subscriptionId']=='sub_test'
    signature=hmac.new(b'local-payment',b'pay_test|sub_test',hashlib.sha256).hexdigest()
    data=dict(plan='starter',region='US',razorpay_payment_id='pay_test',razorpay_subscription_id='sub_test',razorpay_signature=signature)
    def razor(event,payload):
        raw=json.dumps(dict(event=event,payload=payload,created_at=int(time.time())),separators=(',',':'))
        sig=hmac.new(b'local-webhook',raw.encode(),hashlib.sha256).hexdigest()
        r=ctx.request.post(site+'/api/razorpay/webhook',data=raw,headers={'content-type':'application/json','x-razorpay-signature':sig})
        assert r.status==200,(r.status,r.text())
        return r.json()
    sub={'entity':dict(id='sub_test',current_end=int(time.time())+864000)}
    charge=dict(subscription=sub,payment={'entity':dict(id='pay_test',status='captured',amount=299,currency='USD')})
    assert not razor('subscription.charged',charge).get('duplicate')
    first=profile()
    assert razor('subscription.charged',charge)['duplicate']
    post('razorpay/verify-payment',data)
    assert first['plan']=='starter' and first['usageLimit']==400
    post('razorpay/verify-payment',data)
    assert profile()['planExpiresAt']==first['planExpiresAt']
    for action,status in [('pause','paused'),('resume','active'),('cancel','cancel_at_period_end')]:
        post('razorpay/'+action+'-subscription',{})
        assert profile()['subscriptionStatus']==status
    razor('subscription.resumed',dict(subscription=sub))
    assert profile()['subscriptionStatus']=='cancel_at_period_end','late resume reversed cancellation'
    print('PASS trusted region, checkout, duplicate payment, pause/resume/cancel')
    page.goto(site+'/checkout/success')
    page.get_by_text('Verification pending').first.wait_for()
    page.goto(site+'/dashboard')
    page.get_by_role('button',name='Sign out').first.click()
    page.wait_for_url(site+'/')
    assert ctx.request.get(site+'/api/auth/user').status==401
    print('PASS missing payment callback and logout')
    auth=ctx.request.get(site+'/api/auth/github').json()
    state=urllib.parse.parse_qs(urllib.parse.urlparse(auth['url']).query)['state'][0]
    page.goto(site+'/api/auth/callback?code=buyer&state='+urllib.parse.quote(state))
    assert profile()['githubId']==888
    def referrals(cursor=''):
        return ctx.request.get(site+'/api/affiliate/stats'+cursor).json()
    first=referrals()
    second=referrals('?cursor='+first['nextCursor'])
    names=[r['referred_username'] for r in first['referrals']+second['referrals']]
    assert len(names)==len(set(names))==101 and not second['hasMore']
    print('PASS cursor pagination across 101 referrals sharing a timestamp')
    post('paypal/checkout',dict(plan='starter',region='US'))
    confirm=dict(subscription_id='I-TEST',plan='starter',region='US')
    assert post('paypal/verify-payment',confirm,202)['pending']
    assert profile()['plan']=='free'
    sale=dict(id='evt',event_type='PAYMENT.SALE.COMPLETED',resource=dict(id='SALE',billing_agreement_id='I-TEST',amount=dict(total='2.99',currency='USD')))
    post('paypal/webhook',sale)
    assert post('paypal/webhook',sale)['duplicate']
    assert post('paypal/verify-payment',confirm)['success']
    period=profile()['planExpiresAt']
    order=post('subscription/upgrade',dict(provider='paypal',region='US'))
    page.goto(site+'/checkout/success?upgrade=true&token='+order['orderId'])
    page.get_by_text('Open Dashboard',exact=True).first.wait_for()
    user=profile()
    assert user['plan']=='pro' and user['renewalPlan']=='starter' and user['planExpiresAt']==period
    notice=dict(id='capture-notice',event_type='PAYMENT.CAPTURE.COMPLETED',resource=dict(id='CAP',status='COMPLETED',amount=dict(value='3.00',currency_code='USD'),supplementary_data=dict(related_ids=dict(order_id='ORDER'))))
    post('paypal/webhook',notice)
    assert post('paypal/webhook',notice)['duplicate']
    assert profile()['planExpiresAt']==period and profile()['plan']=='pro'
    print('PASS PayPal approval pending, sale and replay, upgrade return, capture and unchanged renewal')
    assert ctx.request.post(site+'/api/verification/worker',data={'action':'claim'},headers={'Origin':site}).status==404
    import base64
    def encode(b):return base64.urlsafe_b64encode(b).decode().rstrip('=')
    now=int(time.time())
    encoded=encode(json.dumps(dict(githubId=101,username='tester',iat=now,exp=now+1800)).encode())
    sig=encode(hmac.new(b'only-for-local-browser-fixtures-123456',encoded.encode(),hashlib.sha256).digest())
    ctx.add_cookies([dict(name='prix_session',value=encoded+'.'+sig,url=site)])
    jobs=post('verification/jobs',{'action':'list'})['jobs']
    assert len(jobs)==5 and all('lease' not in job and 'actor' not in job for job in jobs)
    page.route('**/api/github/repos',lambda r:r.fulfill(json={'repos':[],'selectedRepos':['tester/one']}))
    page.goto(site+'/dashboard')
    page.get_by_text('tester/one #92',exact=True).wait_for()
    page.reload()
    page.get_by_role('article').filter(has_text='tester/one #92').get_by_role('button',name='Cancel run').click()
    page.get_by_role('article').filter(has_text='tester/one #92').get_by_text('cancelled',exact=True).wait_for()
    assert post('verification/jobs',{'action':'list'})['jobs'][0]['state']=='cancelled'
    print('PASS private worker path, dashboard reconnect and owner cancellation')
    if os.getenv('PRIX_E2E_DOCKER')=='1':
        subprocess.run(['node','worker/run.cjs','--once'],check=True,timeout=150,env=dict(os.environ,PRIX_API_ORIGIN=api,PRIX_WORKER_TOKEN='fixture-private-worker-credential-only'))
        job=next(j for j in post('verification/jobs',{'action':'list'})['jobs'] if j['pr']==91)
        assert job['state']=='completed' and job['published'] and job['result']['verified'],job
        assert job['result']['rows'][0]['outcome']=='resolved'
        page.reload()
        page.get_by_text('Full suite verified',exact=True).wait_for()
        print('PASS webhook to API queue to Docker worker to verified PR comment and dashboard')
    ctx.close()
if __name__=='__main__':
    servers=[]
    try:
        servers.append(subprocess.Popen(['node','scripts/e2e-api.cjs']))
        ready(servers[-1],api+'/api/health')
        servers.append(subprocess.Popen(['node','node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3438'],cwd=front,
            env=dict(os.environ,PRIX_BACKEND_URL=api,PRIX_PUBLIC_ORIGIN=site,PRIX_API_SECRET='local-proxy',NEXT_TELEMETRY_DISABLED='1')))
        ready(servers[-1],site+'/api/health')
        with sync_playwright() as pw:
            browser=pw.chromium.launch(channel='chrome',headless=True)
            try:test(browser)
            finally:browser.close()
    finally:
        for p in reversed(servers):
            p.terminate()
            p.wait(timeout=10)
