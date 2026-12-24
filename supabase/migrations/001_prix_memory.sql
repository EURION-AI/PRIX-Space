-- PRIX Persistent Review Memory & Learned Repo Rules
-- Apply in Supabase SQL Editor or via migration pipeline.

CREATE TABLE IF NOT EXISTS review_issues (
  id BIGSERIAL PRIMARY KEY,
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  github_comment_id BIGINT,
  file_path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  severity TEXT NOT NULL,
  issue_type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  suggested_fix TEXT,
  judge_score NUMERIC(4,2),
  model_used TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'fixed', 'dismissed')),
  dismiss_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_review_issues_repo_pr
  ON review_issues (repo_full_name, pr_number, status);

CREATE INDEX IF NOT EXISTS idx_review_issues_comment
  ON review_issues (github_comment_id)
  WHERE github_comment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS repo_learned_rules (
  id BIGSERIAL PRIMARY KEY,
  repo_full_name TEXT NOT NULL,
  rule_text TEXT NOT NULL,
  source_issue_id BIGINT REFERENCES review_issues(id) ON DELETE SET NULL,
  source_kind TEXT NOT NULL DEFAULT 'reaction'
    CHECK (source_kind IN ('reaction', 'reply', 'manual')),
  hit_count INTEGER NOT NULL DEFAULT 1,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (repo_full_name, rule_text)
);

CREATE INDEX IF NOT EXISTS idx_repo_learned_rules_active
  ON repo_learned_rules (repo_full_name, active)
  WHERE active = TRUE;
