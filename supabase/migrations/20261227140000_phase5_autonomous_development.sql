-- Phase 5: Autonomous Development (additive, backend-only RLS)

CREATE TABLE IF NOT EXISTS public.autonomous_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  workspace_id uuid REFERENCES public.connected_workspaces(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('heal','implement','completeness','coordinated')),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','awaiting_approval','running','completed','failed','cancelled','stale')),
  target_ref text NOT NULL,
  base_sha text NOT NULL,
  head_sha text,
  plan_hash text NOT NULL,
  plan_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  approved_scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  approval_actor_id bigint,
  approval_actor_login text,
  approved_at timestamptz,
  max_iterations integer NOT NULL DEFAULT 3 CHECK (max_iterations BETWEEN 1 AND 5),
  iterations_used integer NOT NULL DEFAULT 0 CHECK (iterations_used >= 0),
  max_files integer NOT NULL DEFAULT 5 CHECK (max_files BETWEEN 1 AND 20),
  max_patch_bytes integer NOT NULL DEFAULT 24000 CHECK (max_patch_bytes > 0),
  max_cost_usd numeric(10,4) NOT NULL DEFAULT 0.50 CHECK (max_cost_usd >= 0),
  cost_used_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (cost_used_usd >= 0),
  pr_number integer,
  pr_url text,
  failure_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id bigint UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deadline timestamptz NOT NULL DEFAULT now() + interval '20 minutes'
);
CREATE INDEX IF NOT EXISTS idx_autonomous_runs_owner
  ON public.autonomous_runs(github_id, repository_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_autonomous_runs_active
  ON public.autonomous_runs(status, deadline) WHERE status IN ('awaiting_approval','running');

ALTER TABLE public.autonomous_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.autonomous_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.autonomous_runs TO service_role;
