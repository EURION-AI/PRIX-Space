-- Runs in a subtransaction. The sentinel rolls back every fixture even in autocommit.
do $test$
declare a bigint := -900000000000001; b bigint := a-1;
begin
  if has_table_privilege('anon','public.billing_checkouts','SELECT')
     or has_table_privilege('authenticated','public.billing_checkouts','INSERT')
     or not (select relrowsecurity from pg_class where oid='public.billing_checkouts'::regclass)
    then raise exception 'unexpected browser access'; end if;
  begin
    insert into public.users(id,github_id,username,subscription_id,subscription_provider)
    values(gen_random_uuid()::text,a,'test_a','fixture_sub','paypal'),(gen_random_uuid()::text,b,'test_b','fixture_sub','razorpay');
    update public.users set subscription_event_at=now() where github_id=a;
    update public.users set subscription_status='paused' where github_id=a and subscription_event_at < now()-interval '1 hour';
    if found then raise exception 'accepted stale lifecycle timestamp'; end if;
    if (select usage_limit_cap from public.users where github_id=a)<>15 then raise exception 'wrong free limit'; end if;
    if (select count(*) from public.user_consumption where github_id in(a,b))<>2 then raise exception 'missing counters'; end if;
    begin
      update public.users set subscription_provider='paypal' where github_id=b;
      raise exception 'accepted ambiguous owner';
    exception when unique_violation then null; end;
    insert into public.billing_checkouts(github_id,provider,kind,plan,region,amount,currency)
      values(a,'paypal','subscription','pro','JP',900,'JPY');
    begin
      insert into public.billing_checkouts(github_id,provider,kind,plan,region,amount,currency)
        values(a,'razorpay','subscription','starter','IN',24900,'INR');
      raise exception 'accepted second checkout';
    exception when unique_violation then null; end;
    update public.billing_checkouts set external_id='fixture_sub' where github_id=a;
    insert into public.paypal_plans(internal_plan_id,paypal_plan_id,product_id,amount,currency)
      values('paypal_pro_JP_JPY_900','fixture_plan','fixture_product',900,'JPY') on conflict(internal_plan_id) do nothing;
    if not exists(select from public.paypal_plans p join public.billing_checkouts q
      on p.internal_plan_id=concat_ws('_',q.provider,q.plan,q.region,q.currency,q.amount)
      where q.external_id='fixture_sub' and q.github_id=a and q.provider='paypal') then raise exception 'quote key mismatch'; end if;
    update public.user_consumption set prs_reviewed_monthly=15, last_reset_at='2024-01-31' where github_id=a;
    update public.user_consumption set prs_reviewed_monthly=0,last_reset_at=now() where github_id=a and last_reset_at<'2024-02-29';
    update public.user_consumption set prs_reviewed_monthly=prs_reviewed_monthly+1 where github_id=a;
    update public.user_consumption set prs_reviewed_monthly=0,last_reset_at=now() where github_id=a and last_reset_at<'2024-02-29';
    if (select prs_reviewed_monthly from public.user_consumption where github_id=a)<>1 then raise exception 'double reset'; end if;
    insert into public.revenue_events(event_type,amount,currency,github_id,provider,provider_payment_id)
      values('refund_issued',450,'JPY',a,'paypal','fixture_refund');
    begin
      insert into public.revenue_events(event_type,amount,currency,github_id,provider,provider_payment_id)
        values('refund_issued',450,'JPY',a,'paypal','fixture_refund');
      raise exception 'duplicate payment';
    exception when unique_violation then null; end;
    if has_table_privilege('authenticated','public.ai_reservations','SELECT') then raise exception 'reservation grants'; end if;
    insert into public.ai_reservations(github_id,period_start,reserved)
      select github_id,last_reset_at,0.03 from public.user_consumption where github_id=a;
    update public.user_consumption set ai_reserved_usd=ai_reserved_usd+0.03 where github_id=a;
    with released as (delete from public.ai_reservations where github_id=a returning reserved)
    update public.user_consumption set ai_reserved_usd=ai_reserved_usd-(select sum(reserved) from released),
      ai_spend_usd=ai_spend_usd+0.00000001 where github_id=a;
    if not exists(select from public.user_consumption where github_id=a and ai_spend_usd=0.00000001 and ai_reserved_usd=0)
      then raise exception 'reservation precision'; end if;
    begin
      update public.user_consumption set ai_reserved_usd=-1 where github_id=a;
      raise exception 'accepted negative reservation';
    exception when check_violation then null; end;
    raise exception using errcode='P9001';
  exception when sqlstate 'P9001' then null; end;
  if exists(select from public.users where github_id in(a,b)) then raise exception 'fixture leak'; end if;
end $test$;
