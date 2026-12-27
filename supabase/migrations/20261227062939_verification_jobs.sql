-- Backend-only metadata. No credentials, patches, logs or archive data.
CREATE TABLE public.verification_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
 installation_id bigint NOT NULL, repository_id bigint NOT NULL,
 repo text NOT NULL, pr integer NOT NULL CHECK(pr>0),
 actor_id bigint NOT NULL, actor text NOT NULL,
 request_id bigint UNIQUE NOT NULL, report_id bigint,
 plan text NOT NULL CHECK(plan IN ('pro','pro_plus','team')),
 baseline text NOT NULL, candidate text NOT NULL, scope text NOT NULL CHECK(scope IN ('focused','full')),
 policy jsonb NOT NULL, result jsonb,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','completed','partial','failed','cancelled','stale')),
 step text NOT NULL DEFAULT 'queued', attempts int NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 2),
 lease uuid, lease_until timestamptz, published boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 deadline timestamptz NOT NULL DEFAULT now()+interval '15 minutes'
);
CREATE UNIQUE INDEX verification_one_active ON public.verification_jobs(repository_id,pr)
 WHERE state IN ('queued','running');
CREATE INDEX verification_by_owner ON public.verification_jobs(github_id,created_at DESC);
CREATE INDEX verification_queue ON public.verification_jobs(created_at) WHERE state IN ('queued','running');
CREATE INDEX verification_retention ON public.verification_jobs(created_at);
CREATE TABLE public.verification_workers (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 seen_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.verification_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.verification_workers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.verification_jobs,public.verification_workers FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.verification_jobs,public.verification_workers TO service_role;
