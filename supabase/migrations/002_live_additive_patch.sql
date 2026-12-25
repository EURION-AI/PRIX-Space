-- PRIX Additive Live Migration Patch (SAFE / ZERO-DOWNTIME — DO NOT DROP LIVE TABLES)
-- Apply to LIVE (fvqmiatjaeehiyyeptdu) ONLY after preview testing passes on staging
-- and you have explicitly approved the rollout.
--
-- Keeps all existing users, referrals, revenue_events, audit_logs, and daily_aggregates intact.

BEGIN;

-- 1. Fix crash bug #1: processed_webhooks.provider missing on live
ALTER TABLE public.processed_webhooks
  ADD COLUMN IF NOT EXISTS provider TEXT
    CHECK (provider IS NULL OR provider IN ('razorpay', 'paypal'));

CREATE INDEX IF NOT EXISTS idx_processed_webhooks_processed_at
  ON public.processed_webhooks (processed_at);

-- 2. Fix crash bug #2: affiliate_users.tier missing on live + add click_count
ALTER TABLE public.affiliate_users
  ADD COLUMN IF NOT EXISTS tier TEXT
    CHECK (tier IS NULL OR tier IN ('starter', 'pro')),
  ADD COLUMN IF NOT EXISTS click_count INTEGER NOT NULL DEFAULT 0
    CHECK (click_count >= 0);

-- 3. Add persistent 30% AI USD budget cap & spend tracking (survives HF Space restarts)
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS ai_budget_cap_usd NUMERIC(10,4) NOT NULL DEFAULT 0
    CHECK (ai_budget_cap_usd >= 0);

UPDATE public.users
SET ai_budget_cap_usd = CASE plan
  WHEN 'starter' THEN 0.90
  WHEN 'pro' THEN 1.80
  WHEN 'pro_plus' THEN 2.70
  WHEN 'team' THEN 5.70
  ELSE 0
END
WHERE ai_budget_cap_usd = 0 AND plan IN ('starter', 'pro', 'pro_plus', 'team');

ALTER TABLE public.user_consumption
  ADD COLUMN IF NOT EXISTS ai_spend_usd NUMERIC(10,6) NOT NULL DEFAULT 0
    CHECK (ai_spend_usd >= 0),
  ADD COLUMN IF NOT EXISTS ai_tokens_monthly BIGINT NOT NULL DEFAULT 0
    CHECK (ai_tokens_monthly >= 0);

-- 4. Extend audit_logs with per-action AI cost & latency metrics
ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS operation_type TEXT NOT NULL DEFAULT 'review'
    CHECK (operation_type IN ('review', 'fix', 'plan')),
  ADD COLUMN IF NOT EXISTS model_used TEXT,
  ADD COLUMN IF NOT EXISTS tokens_used INTEGER CHECK (tokens_used IS NULL OR tokens_used >= 0),
  ADD COLUMN IF NOT EXISTS cost_usd NUMERIC(10,6) CHECK (cost_usd IS NULL OR cost_usd >= 0),
  ADD COLUMN IF NOT EXISTS duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0);

-- 5. Add missing useful indexes & drop redundant duplicate indexes on live
CREATE INDEX IF NOT EXISTS idx_audit_logs_github_created ON public.audit_logs (github_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_revenue_events_created_at ON public.revenue_events (created_at DESC);

DROP INDEX IF EXISTS public.idx_users_github_id;
DROP INDEX IF EXISTS public.idx_affiliate_users_github_id;
DROP INDEX IF EXISTS public.idx_affiliate_users_code;
DROP INDEX IF EXISTS public.idx_referrals_github_id;

-- 6. Harden handle_new_user_consumption() search_path + conflict safety
CREATE OR REPLACE FUNCTION public.handle_new_user_consumption()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.user_consumption (github_id)
  VALUES (NEW.github_id)
  ON CONFLICT (github_id) DO NOTHING;
  RETURN NEW;
END;
$$;

-- 7. Retention pruning helper (manual or pg_cron; non-SECURITY DEFINER)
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
BEGIN
  DELETE FROM public.processed_webhooks
    WHERE processed_at < NOW() - make_interval(days => webhook_retention_days);
  GET DIAGNOSTICS deleted_webhooks = ROW_COUNT;

  DELETE FROM public.audit_logs
    WHERE created_at < NOW() - make_interval(days => audit_retention_days);
  GET DIAGNOSTICS deleted_audits = ROW_COUNT;

  RETURN jsonb_build_object(
    'deleted_webhooks', deleted_webhooks,
    'deleted_audits', deleted_audits
  );
END;
$$;

REVOKE ALL ON FUNCTION public.prune_old_records(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;

-- 8. Optional cleanup ONLY after confirming zero callers use legacy tables/columns:
-- ALTER TABLE public.users DROP COLUMN IF EXISTS monthly_prs_reviewed, DROP COLUMN IF EXISTS last_reset_month, DROP COLUMN IF EXISTS prs_reviewed;
-- ALTER TABLE public.user_consumption DROP COLUMN IF EXISTS large_prs_reviewed_monthly;
-- ALTER TABLE public.revenue_events DROP COLUMN IF EXISTS customer_id;
-- DROP TABLE IF EXISTS public.dashboard_metrics, public.issue_plan_logs, public.quota_usage;

COMMIT;
