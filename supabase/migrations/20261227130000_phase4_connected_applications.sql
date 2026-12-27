-- Phase 4: Connected Applications (additive, backward-compatible, backend-only RLS)

CREATE TABLE IF NOT EXISTS public.connected_workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  name text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_connected_workspaces_owner
  ON public.connected_workspaces(github_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.workspace_repositories (
  workspace_id uuid NOT NULL REFERENCES public.connected_workspaces(id) ON DELETE CASCADE,
  repository_id bigint NOT NULL,
  installation_id bigint NOT NULL,
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  repo_full_name text NOT NULL,
  role text NOT NULL DEFAULT 'shared' CHECK (role IN ('producer','consumer','shared')),
  permission_scope text NOT NULL DEFAULT 'read_contracts' CHECK (permission_scope IN ('read_metadata','read_contracts','propose_pr')),
  approval_status text NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending','approved','revoked')),
  approved_by_id bigint,
  approved_at timestamptz,
  is_private boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, repository_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_repos_lookup
  ON public.workspace_repositories(installation_id, repository_id, approval_status);

CREATE TABLE IF NOT EXISTS public.workspace_schema_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.connected_workspaces(id) ON DELETE CASCADE,
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  provider text NOT NULL DEFAULT 'supabase' CHECK (provider IN ('supabase','postgres','prisma','drizzle','mysql')),
  label text NOT NULL,
  access_mode text NOT NULL DEFAULT 'read_only_metadata' CHECK (access_mode = 'read_only_metadata'),
  metadata_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disconnected')),
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_workspace_schemas_ws
  ON public.workspace_schema_sources(workspace_id, status);

CREATE TABLE IF NOT EXISTS public.workspace_contract_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.connected_workspaces(id) ON DELETE CASCADE,
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  producer_repo_id bigint NOT NULL,
  consumer_repo_id bigint NOT NULL,
  producer_commit_sha text,
  consumer_commit_sha text,
  status text NOT NULL CHECK (status IN ('compatible','breaking','warning','incomplete')),
  mismatches jsonb NOT NULL DEFAULT '[]'::jsonb,
  generated_tests jsonb NOT NULL DEFAULT '[]'::jsonb,
  rollout_plan jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_workspace_contracts_ws
  ON public.workspace_contract_checks(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.release_readiness_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  workspace_id uuid REFERENCES public.connected_workspaces(id) ON DELETE SET NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  commit_sha text NOT NULL,
  environment text NOT NULL DEFAULT 'staging' CHECK (environment IN ('preview','staging','production')),
  status text NOT NULL CHECK (status IN ('ready','blocked','incomplete')),
  blockers jsonb NOT NULL DEFAULT '[]'::jsonb,
  follow_ups jsonb NOT NULL DEFAULT '[]'::jsonb,
  manual_checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  missing_evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_timestamps jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_release_readiness_owner
  ON public.release_readiness_reports(github_id, repository_id, created_at DESC);

ALTER TABLE public.connected_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_repositories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_schema_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_contract_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.release_readiness_reports ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON
  public.connected_workspaces,
  public.workspace_repositories,
  public.workspace_schema_sources,
  public.workspace_contract_checks,
  public.release_readiness_reports
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.connected_workspaces,
  public.workspace_repositories,
  public.workspace_schema_sources,
  public.workspace_contract_checks,
  public.release_readiness_reports
TO service_role;
