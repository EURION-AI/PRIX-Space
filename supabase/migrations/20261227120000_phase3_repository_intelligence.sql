-- Phase 3: Repository Intelligence (additive, backward-compatible, backend-only RLS)
-- Scoped strictly by github_id, installation_id, and repository_id with cascading deletion.

ALTER TABLE public.audit_logs
  DROP CONSTRAINT IF EXISTS audit_logs_operation_type_check;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_operation_type_check
  CHECK (operation_type IN (
    'review','fix','plan','merge','test',
    'audit','ask','docs','walkthrough',
    'impact','contract','heal','implement','completeness'
  ));

-- 1. Repository indexing state (one row per installation + repository)
CREATE TABLE IF NOT EXISTS public.repo_index_state (
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  repo_full_name text NOT NULL,
  default_branch text NOT NULL DEFAULT 'main',
  commit_sha text NOT NULL,
  file_count integer NOT NULL DEFAULT 0 CHECK (file_count >= 0),
  symbol_count integer NOT NULL DEFAULT 0 CHECK (symbol_count >= 0),
  truncated boolean NOT NULL DEFAULT false,
  index_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, repository_id)
);
CREATE INDEX IF NOT EXISTS idx_repo_index_state_owner
  ON public.repo_index_state(github_id, updated_at DESC);

-- 2. Revision-pinned file index entries (metadata & graph edges only; no raw source code)
CREATE TABLE IF NOT EXISTS public.repo_index_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  commit_sha text NOT NULL,
  file_path text NOT NULL,
  blob_sha text NOT NULL,
  language text NOT NULL,
  byte_size integer NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  imports jsonb NOT NULL DEFAULT '[]'::jsonb,
  exports jsonb NOT NULL DEFAULT '[]'::jsonb,
  symbols jsonb NOT NULL DEFAULT '[]'::jsonb,
  calls jsonb NOT NULL DEFAULT '[]'::jsonb,
  routes jsonb NOT NULL DEFAULT '[]'::jsonb,
  db_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  test_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  dependencies jsonb NOT NULL DEFAULT '[]'::jsonb,
  complexity integer NOT NULL DEFAULT 0 CHECK (complexity >= 0),
  line_count integer NOT NULL DEFAULT 0 CHECK (line_count >= 0),
  indexed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (installation_id, repository_id, commit_sha, file_path)
);
CREATE INDEX IF NOT EXISTS idx_repo_index_entries_blob
  ON public.repo_index_entries(installation_id, repository_id, blob_sha);
CREATE INDEX IF NOT EXISTS idx_repo_index_entries_owner
  ON public.repo_index_entries(github_id, repository_id, commit_sha);

-- 3. Repository health audits
CREATE TABLE IF NOT EXISTS public.repo_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  commit_sha text NOT NULL,
  scope text NOT NULL DEFAULT 'full' CHECK (scope IN ('full','performance','dependencies','database','architecture')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','partial','failed','cancelled')),
  progress_step text NOT NULL DEFAULT 'queued',
  actor_id bigint NOT NULL,
  actor_login text NOT NULL,
  request_id bigint UNIQUE,
  findings_count integer NOT NULL DEFAULT 0 CHECK (findings_count >= 0),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  diff_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  report_md text,
  excluded_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
  cost_budget_usd numeric(10,4) NOT NULL DEFAULT 0 CHECK (cost_budget_usd >= 0),
  cost_used_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (cost_used_usd >= 0),
  previous_audit_id uuid REFERENCES public.repo_audits(id) ON DELETE SET NULL,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_repo_audits_owner_repo
  ON public.repo_audits(github_id, repository_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_repo_audits_active
  ON public.repo_audits(status, created_at) WHERE status IN ('queued','running');

-- 4. Individual audit findings with stable identity across line movement
CREATE TABLE IF NOT EXISTS public.repo_audit_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id uuid NOT NULL REFERENCES public.repo_audits(id) ON DELETE CASCADE,
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  commit_sha text NOT NULL,
  finding_key text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info','low','medium','high','critical')),
  confidence text NOT NULL CHECK (confidence IN ('low','medium','high')),
  category text NOT NULL,
  classification text NOT NULL DEFAULT 'confirmed' CHECK (classification IN ('confirmed','hypothetical')),
  file_path text NOT NULL,
  start_line integer NOT NULL CHECK (start_line >= 1),
  end_line integer NOT NULL CHECK (end_line >= 1),
  title text NOT NULL,
  evidence text NOT NULL,
  impact text NOT NULL,
  reproduction text,
  recommended_fix text NOT NULL,
  verification_method text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','false-positive','accepted-risk','suppressed')),
  suppression_reason text,
  suppressed_until timestamptz,
  github_issue_number integer,
  github_issue_url text,
  influenced_by_memory_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (audit_id, finding_key)
);
CREATE INDEX IF NOT EXISTS idx_repo_audit_findings_key
  ON public.repo_audit_findings(installation_id, repository_id, finding_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_repo_audit_findings_owner
  ON public.repo_audit_findings(github_id, repository_id, severity, status);

-- 5. Scheduled repository audits
CREATE TABLE IF NOT EXISTS public.repo_audit_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  frequency text NOT NULL DEFAULT 'weekly' CHECK (frequency IN ('daily','weekly','biweekly','paused')),
  scope text NOT NULL DEFAULT 'full' CHECK (scope IN ('full','performance','dependencies','database','architecture')),
  max_cost_usd numeric(10,4) NOT NULL DEFAULT 0.25 CHECK (max_cost_usd >= 0),
  enabled boolean NOT NULL DEFAULT true,
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_audit_id uuid REFERENCES public.repo_audits(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (installation_id, repository_id)
);
CREATE INDEX IF NOT EXISTS idx_repo_audit_schedules_due
  ON public.repo_audit_schedules(next_run_at) WHERE enabled = true AND next_run_at IS NOT NULL;

-- 6. Tenant-isolated persistent repository memory (org_id prepared for Phase 6)
CREATE TABLE IF NOT EXISTS public.repo_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  org_id bigint,
  scope text NOT NULL DEFAULT 'repo' CHECK (scope IN ('repo','org')),
  category text NOT NULL DEFAULT 'convention' CHECK (category IN ('convention','architecture','library','business','security','mistake','testing','pattern')),
  rule_text text NOT NULL,
  source_kind text NOT NULL DEFAULT 'command' CHECK (source_kind IN ('command','reaction','reply','manual')),
  source_ref text,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected','disabled','expired')),
  proposed_by_id bigint NOT NULL,
  proposed_by_login text NOT NULL,
  approved_by_id bigint,
  approved_by_login text,
  approved_at timestamptz,
  expires_at timestamptz,
  hit_count integer NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
  last_influenced_at timestamptz,
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_repo_memories_lookup
  ON public.repo_memories(installation_id, repository_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_repo_memories_owner
  ON public.repo_memories(github_id, updated_at DESC);

-- 7. Repository-scoped Q&A conversations & messages
CREATE TABLE IF NOT EXISTS public.repo_chat_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  commit_sha text NOT NULL,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_repo_chat_conv_owner
  ON public.repo_chat_conversations(github_id, repository_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.repo_chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.repo_chat_conversations(id) ON DELETE CASCADE,
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content text NOT NULL,
  citations jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  inferences jsonb NOT NULL DEFAULT '[]'::jsonb,
  limitations jsonb NOT NULL DEFAULT '[]'::jsonb,
  mermaid text,
  commit_sha text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_repo_chat_msgs_conv
  ON public.repo_chat_messages(conversation_id, created_at ASC);

-- 8. Automatic documentation proposals
CREATE TABLE IF NOT EXISTS public.repo_docs_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  commit_sha text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('gaps','readme','api','architecture','changelog')),
  target_path text NOT NULL,
  content_md text NOT NULL,
  diff_summary text NOT NULL,
  stale_docs jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','proposed','superseded','rejected')),
  pr_number integer,
  pr_url text,
  branch_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_repo_docs_owner_repo
  ON public.repo_docs_proposals(github_id, repository_id, created_at DESC);

-- 9. Single tracked PR walkthrough comment per PR (prevents duplicates on new commits)
CREATE TABLE IF NOT EXISTS public.pr_walkthroughs (
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  pr_number integer NOT NULL CHECK (pr_number > 0),
  github_id bigint NOT NULL REFERENCES public.users(github_id) ON DELETE CASCADE,
  repo_full_name text NOT NULL,
  commit_sha text NOT NULL,
  github_comment_id bigint,
  effort_estimate text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, repository_id, pr_number)
);
CREATE INDEX IF NOT EXISTS idx_pr_walkthroughs_owner
  ON public.pr_walkthroughs(github_id, updated_at DESC);

-- Enable RLS & restrict exclusively to service_role (backend-only access)
ALTER TABLE public.repo_index_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_index_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_audit_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_audit_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_chat_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repo_docs_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pr_walkthroughs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON
  public.repo_index_state,
  public.repo_index_entries,
  public.repo_audits,
  public.repo_audit_findings,
  public.repo_audit_schedules,
  public.repo_memories,
  public.repo_chat_conversations,
  public.repo_chat_messages,
  public.repo_docs_proposals,
  public.pr_walkthroughs
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.repo_index_state,
  public.repo_index_entries,
  public.repo_audits,
  public.repo_audit_findings,
  public.repo_audit_schedules,
  public.repo_memories,
  public.repo_chat_conversations,
  public.repo_chat_messages,
  public.repo_docs_proposals,
  public.pr_walkthroughs
TO service_role;
