-- Additive performance migration: covering indexes for foreign keys flagged by Supabase advisors
-- Project: prix-2027 (ctgazscenupzczoyypsv)

CREATE INDEX IF NOT EXISTS idx_autonomous_runs_workspace_id
  ON public.autonomous_runs (workspace_id);

CREATE INDEX IF NOT EXISTS idx_release_readiness_reports_workspace_id
  ON public.release_readiness_reports (workspace_id);

CREATE INDEX IF NOT EXISTS idx_repo_audit_schedules_github_id
  ON public.repo_audit_schedules (github_id);

CREATE INDEX IF NOT EXISTS idx_repo_audit_schedules_last_audit_id
  ON public.repo_audit_schedules (last_audit_id);

CREATE INDEX IF NOT EXISTS idx_repo_audits_previous_audit_id
  ON public.repo_audits (previous_audit_id);

CREATE INDEX IF NOT EXISTS idx_repo_chat_messages_github_id
  ON public.repo_chat_messages (github_id);

CREATE INDEX IF NOT EXISTS idx_workspace_contract_checks_github_id
  ON public.workspace_contract_checks (github_id);

CREATE INDEX IF NOT EXISTS idx_workspace_repositories_github_id
  ON public.workspace_repositories (github_id);

CREATE INDEX IF NOT EXISTS idx_workspace_schema_sources_github_id
  ON public.workspace_schema_sources (github_id);
