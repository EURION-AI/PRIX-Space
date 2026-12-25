-- PRIX Clean Core Schema (10 Lean, Connected, Zero-Bloat Tables)
-- Staging baseline — verified against live (fvqmiatjaeehiyyeptdu) with redundant
-- columns, dead tables, and duplicate indexes removed.

-- 1. USERS
CREATE TABLE IF NOT EXISTS public.users (
  id TEXT PRIMARY KEY,
  github_id BIGINT NOT NULL UNIQUE,
  username TEXT NOT NULL,
  email TEXT UNIQUE,
  avatar_url TEXT,
  plan TEXT NOT NULL DEFAULT 'free'
    CHECK (plan IN ('free', 'starter', 'pro', 'pro_plus', 'team')),
  selected_repos JSONB NOT NULL DEFAULT '[]'::jsonb,
  github_installation_id BIGINT,
  installation_status TEXT NOT NULL DEFAULT 'disconnected'
    CHECK (installation_status IN ('disconnected', 'connected', 'suspended')),
  subscription_id TEXT,
  subscription_provider TEXT
    CHECK (subscription_provider IS NULL OR subscription_provider IN ('razorpay', 'paypal', 'reward')),
  queued_plan TEXT
    CHECK (queued_plan IS NULL OR queued_plan IN ('free', 'starter', 'pro', 'pro_plus', 'team')),
  plan_started_at TIMESTAMPTZ,
  plan_expires_at TIMESTAMPTZ,
  billing_day SMALLINT NOT NULL DEFAULT 1
    CHECK (billing_day BETWEEN 1 AND 31),
  usage_limit_cap INTEGER NOT NULL DEFAULT 30
    CHECK (usage_limit_cap >= 0),
  ai_budget_cap_usd NUMERIC(10,4) NOT NULL DEFAULT 0
    CHECK (ai_budget_cap_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_plan_expires
  ON public.users (plan_expires_at)
  WHERE plan <> 'free' AND plan_expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_installation_id
  ON public.users (github_installation_id)
  WHERE github_installation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_subscription_id
  ON public.users (subscription_id)
  WHERE subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_selected_repos
  ON public.users USING gin (selected_repos);

-- 2. USER CONSUMPTION
CREATE TABLE IF NOT EXISTS public.user_consumption (
  github_id BIGINT PRIMARY KEY REFERENCES public.users (github_id) ON DELETE CASCADE,
  prs_reviewed_daily INTEGER NOT NULL DEFAULT 0 CHECK (prs_reviewed_daily >= 0),
  prs_reviewed_monthly INTEGER NOT NULL DEFAULT 0 CHECK (prs_reviewed_monthly >= 0),
  auto_prs_monthly INTEGER NOT NULL DEFAULT 0 CHECK (auto_prs_monthly >= 0),
  issues_planned_monthly INTEGER NOT NULL DEFAULT 0 CHECK (issues_planned_monthly >= 0),
  monthly_grand_total INTEGER NOT NULL DEFAULT 0 CHECK (monthly_grand_total >= 0),
  prs_reviewed_total INTEGER NOT NULL DEFAULT 0 CHECK (prs_reviewed_total >= 0),
  auto_prs_total INTEGER NOT NULL DEFAULT 0 CHECK (auto_prs_total >= 0),
  issues_planned_total INTEGER NOT NULL DEFAULT 0 CHECK (issues_planned_total >= 0),
  ai_spend_usd NUMERIC(10,6) NOT NULL DEFAULT 0 CHECK (ai_spend_usd >= 0),
  ai_tokens_monthly BIGINT NOT NULL DEFAULT 0 CHECK (ai_tokens_monthly >= 0),
  last_daily_reset TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_reset_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

DROP TRIGGER IF EXISTS on_user_created_consumption ON public.users;
CREATE TRIGGER on_user_created_consumption
  AFTER INSERT ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user_consumption();

-- 3. AUDIT LOGS
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id BIGSERIAL PRIMARY KEY,
  github_id BIGINT REFERENCES public.users (github_id) ON DELETE CASCADE,
  repo_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  operation_type TEXT NOT NULL DEFAULT 'review'
    CHECK (operation_type IN ('review', 'fix', 'plan')),
  model_used TEXT,
  tokens_used INTEGER CHECK (tokens_used IS NULL OR tokens_used >= 0),
  cost_usd NUMERIC(10,6) CHECK (cost_usd IS NULL OR cost_usd >= 0),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_github_created ON public.audit_logs (github_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs (created_at);

-- 4. AFFILIATE USERS
CREATE TABLE IF NOT EXISTS public.affiliate_users (
  id TEXT PRIMARY KEY,
  github_id BIGINT NOT NULL UNIQUE REFERENCES public.users (github_id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  affiliate_code TEXT NOT NULL UNIQUE,
  click_count INTEGER NOT NULL DEFAULT 0 CHECK (click_count >= 0),
  referral_count INTEGER NOT NULL DEFAULT 0 CHECK (referral_count >= 0),
  paid_referral_count INTEGER NOT NULL DEFAULT 0 CHECK (paid_referral_count >= 0),
  reward_claimed BOOLEAN NOT NULL DEFAULT FALSE,
  reward_claimed_at TIMESTAMPTZ,
  tier TEXT CHECK (tier IS NULL OR tier IN ('starter', 'pro')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. REFERRALS
CREATE TABLE IF NOT EXISTS public.referrals (
  id TEXT PRIMARY KEY,
  affiliate_id TEXT NOT NULL REFERENCES public.affiliate_users (id) ON DELETE CASCADE,
  referred_github_id BIGINT UNIQUE REFERENCES public.users (github_id) ON DELETE CASCADE,
  referred_username TEXT NOT NULL,
  referred_ip_hash TEXT NOT NULL,
  has_purchased BOOLEAN NOT NULL DEFAULT FALSE,
  purchased_plan TEXT,
  purchased_amount INTEGER CHECK (purchased_amount IS NULL OR purchased_amount >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_referrals_affiliate_id ON public.referrals (affiliate_id);
CREATE INDEX IF NOT EXISTS idx_referrals_ip_hash ON public.referrals (referred_ip_hash);

-- 6. REVENUE EVENTS
CREATE TABLE IF NOT EXISTS public.revenue_events (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  github_id BIGINT REFERENCES public.users (github_id) ON DELETE SET NULL,
  subscription_tier TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_revenue_events_github_id ON public.revenue_events (github_id);
CREATE INDEX IF NOT EXISTS idx_revenue_events_created_at ON public.revenue_events (created_at DESC);

-- 7. RAZORPAY PLANS
CREATE TABLE IF NOT EXISTS public.razorpay_plans (
  id SERIAL PRIMARY KEY,
  internal_plan_id TEXT NOT NULL UNIQUE,
  razorpay_plan_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. PAYPAL PLANS
CREATE TABLE IF NOT EXISTS public.paypal_plans (
  id SERIAL PRIMARY KEY,
  internal_plan_id TEXT NOT NULL UNIQUE,
  paypal_plan_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. PROCESSED WEBHOOKS
CREATE TABLE IF NOT EXISTS public.processed_webhooks (
  event_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'paypal')),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_processed_webhooks_processed_at ON public.processed_webhooks (processed_at);

-- 10. DAILY AGGREGATES
CREATE TABLE IF NOT EXISTS public.daily_aggregates (
  id BIGSERIAL PRIMARY KEY,
  date DATE NOT NULL,
  metric_category TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  total_value NUMERIC NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 1,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (date, metric_category, metric_name)
);

CREATE INDEX IF NOT EXISTS idx_daily_aggregates_date_cat ON public.daily_aggregates (date, metric_category);

-- 11. SECURITY: Deny-all RLS + revoke Data API grants on every table in public
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'users',
    'user_consumption',
    'audit_logs',
    'affiliate_users',
    'referrals',
    'revenue_events',
    'razorpay_plans',
    'paypal_plans',
    'processed_webhooks',
    'daily_aggregates'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', tbl);
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.handle_new_user_consumption() FROM PUBLIC, anon, authenticated;

-- 12. RETENTION HELPER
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
