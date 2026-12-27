-- All fixture rows are rolled back, even if invoked without an outer transaction.
DO $verify$
DECLARE
  member bigint := -900000000000089;
  run_id uuid;
  relation regclass;
BEGIN
  FOREACH relation IN ARRAY ARRAY['public.verification_jobs'::regclass,'public.verification_workers'::regclass] LOOP
    IF has_table_privilege('anon',relation,'SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('authenticated',relation,'SELECT,INSERT,UPDATE,DELETE')
      OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid=relation)
    THEN RAISE EXCEPTION 'unexpected verification access'; END IF;
  END LOOP;
  BEGIN
    INSERT INTO public.users(id,github_id,username) VALUES(gen_random_uuid()::text,member,'verify_fixture');
    INSERT INTO public.verification_jobs(github_id,installation_id,repository_id,repo,pr,actor_id,actor,request_id,plan,baseline,candidate,scope,policy)
    VALUES(member,member,member,'fixture/test',11,member,'fixture',member,'pro',repeat('a',40),repeat('b',40),'full','{}') RETURNING id INTO run_id;
    BEGIN
      INSERT INTO public.verification_jobs(github_id,installation_id,repository_id,repo,pr,actor_id,actor,request_id,plan,baseline,candidate,scope,policy)
      VALUES(member,member,member,'fixture/test',11,member,'fixture',member-1,'pro',repeat('a',40),repeat('b',40),'focused','{}');
      RAISE EXCEPTION 'accepted concurrent verification';
    EXCEPTION WHEN unique_violation THEN NULL; END;
    UPDATE public.verification_jobs SET state='cancelled' WHERE id=run_id;
    BEGIN
      INSERT INTO public.verification_jobs(github_id,installation_id,repository_id,repo,pr,actor_id,actor,request_id,plan,baseline,candidate,scope,policy)
      VALUES(member,member,member,'fixture/test',11,member,'fixture',member,'pro',repeat('a',40),repeat('b',40),'focused','{}');
      RAISE EXCEPTION 'accepted duplicate delivery';
    EXCEPTION WHEN unique_violation THEN NULL; END;
    BEGIN
      UPDATE public.verification_jobs SET attempts=3 WHERE id=run_id;
      RAISE EXCEPTION 'accepted excess attempts';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
      UPDATE public.verification_jobs SET plan='starter' WHERE id=run_id;
      RAISE EXCEPTION 'accepted ineligible tier';
    EXCEPTION WHEN check_violation THEN NULL; END;
    DELETE FROM public.users WHERE github_id=member;
    IF EXISTS(SELECT FROM public.verification_jobs WHERE id=run_id) THEN RAISE EXCEPTION 'cascade failed'; END IF;
    RAISE SQLSTATE 'P9182';
  EXCEPTION WHEN SQLSTATE 'P9182' THEN NULL; END;
END $verify$;
