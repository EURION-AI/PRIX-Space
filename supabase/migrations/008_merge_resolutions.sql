-- Merge conflict resolution tracking & atomic idempotency (backend only).
-- Never stores repository source code, diffs, prompts, or tokens.

ALTER TABLE public.audit_logs
  DROP CONSTRAINT IF EXISTS audit_logs_operation_type_check;

ALTER TABLE public.audit_logs
  ADD CONSTRAINT audit_logs_operation_type_check
  CHECK (operation_type IN ('review', 'fix', 'plan', 'merge'));

CREATE TABLE IF NOT EXISTS public.merge_resolutions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id BIGINT NOT NULL REFERENCES public.users (github_id) ON DELETE CASCADE,
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  target_mode TEXT NOT NULL CHECK (target_mode IN ('head_branch', 'new_base_pr')),
  target_branch TEXT NOT NULL,
  resolution_branch TEXT,
  resolution_pr_number INTEGER CHECK (resolution_pr_number IS NULL OR resolution_pr_number > 0),
  resolution_pr_url TEXT,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'needs_manual', 'failed')),
  conflict_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS merge_resolutions_active_unique
  ON public.merge_resolutions (repo_full_name, pr_number, head_sha, base_sha)
  WHERE status IN ('running', 'completed');

CREATE INDEX IF NOT EXISTS idx_merge_resolutions_owner_created
  ON public.merge_resolutions (github_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_merge_resolutions_created_at
  ON public.merge_resolutions (created_at);

ALTER TABLE public.merge_resolutions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.merge_resolutions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.merge_resolutions TO service_role;

CREATE OR REPLACE FUNCTION public.prune_old_records(
  webhook_retention_days INTEGER DEFAULT 60,
  audit_retention_days INTEGER DEFAULT 180
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  deleted_webhooks INTEGER;
  deleted_audits INTEGER;
  deleted_merges INTEGER;
BEGIN
  DELETE FROM public.processed_webhooks
    WHERE processed_at < NOW() - make_interval(days => webhook_retention_days);
  GET DIAGNOSTICS deleted_webhooks = ROW_COUNT;

  DELETE FROM public.audit_logs
    WHERE created_at < NOW() - make_interval(days => audit_retention_days);
  GET DIAGNOSTICS deleted_audits = ROW_COUNT;

  DELETE FROM public.merge_resolutions
    WHERE status <> 'running'
      AND created_at < NOW() - make_interval(days => audit_retention_days);
  GET DIAGNOSTICS deleted_merges = ROW_COUNT;

  RETURN jsonb_build_object(
    'deleted_webhooks', deleted_webhooks,
    'deleted_audits', deleted_audits,
    'deleted_merges', deleted_merges
  );
END;
$$;

REVOKE ALL ON FUNCTION public.prune_old_records(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
