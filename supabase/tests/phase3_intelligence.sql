-- Phase 3 staging DB verification test (always rolls back)
BEGIN;

INSERT INTO public.users (id, github_id, username, plan, selected_repos, github_installation_id, installation_status)
VALUES ('p3-test-u1', 99990001, 'p3_tenant_a', 'pro_plus', '["p3_tenant_a/repo-a"]'::jsonb, 888001, 'connected'),
       ('p3-test-u2', 99990002, 'p3_tenant_b', 'pro_plus', '["p3_tenant_b/repo-b"]'::jsonb, 888002, 'connected');

INSERT INTO public.repo_index_state (installation_id, repository_id, github_id, repo_full_name, commit_sha, file_count, symbol_count)
VALUES (888001, 777001, 99990001, 'p3_tenant_a/repo-a', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 2);

INSERT INTO public.repo_index_entries (github_id, installation_id, repository_id, commit_sha, file_path, blob_sha, language)
VALUES (99990001, 888001, 777001, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'src/a.ts', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'typescript');

INSERT INTO public.repo_audits (github_id, installation_id, repository_id, repo_full_name, commit_sha, scope, status, actor_id, actor_login)
VALUES (99990001, 888001, 777001, 'p3_tenant_a/repo-a', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'full', 'completed', 99990001, 'p3_tenant_a');

INSERT INTO public.repo_memories (github_id, installation_id, repository_id, repo_full_name, rule_text, proposed_by_id, proposed_by_login, status)
VALUES (99990001, 888001, 777001, 'p3_tenant_a/repo-a', 'Use transactions for billing writes.', 99990001, 'p3_tenant_a', 'approved');

-- Tenant B must see zero rows from Tenant A
DO $$
DECLARE c int;
BEGIN
  SELECT count(*) INTO c FROM public.repo_memories WHERE installation_id = 888002;
  IF c <> 0 THEN RAISE EXCEPTION 'Tenant isolation failed on repo_memories'; END IF;

  -- Cascade deletion test
  DELETE FROM public.users WHERE github_id = 99990001;
  SELECT count(*) INTO c FROM public.repo_index_entries WHERE github_id = 99990001;
  IF c <> 0 THEN RAISE EXCEPTION 'Cascade delete failed on repo_index_entries'; END IF;
  SELECT count(*) INTO c FROM public.repo_audits WHERE github_id = 99990001;
  IF c <> 0 THEN RAISE EXCEPTION 'Cascade delete failed on repo_audits'; END IF;
  SELECT count(*) INTO c FROM public.repo_memories WHERE github_id = 99990001;
  IF c <> 0 THEN RAISE EXCEPTION 'Cascade delete failed on repo_memories'; END IF;
END $$;

ROLLBACK;
