-- PRIX Billing Lifecycle Hardening Migration (003)
-- Additive, idempotent, zero-downtime migration.
-- Supports: start -> pause -> resume -> past_due -> cancel_at_period_end -> cancelled/halted/expired -> restart,
-- stale-webhook guards, refund/chargeback tracking, and unified verify+webhook revenue deduplication.

-- 1. Extend public.users with lifecycle tracking columns
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'none'
    CHECK (subscription_status IN (
      'none',
      'pending',
      'active',
      'paused',
      'past_due',
      'cancel_at_period_end',
      'cancelled',
      'halted',
      'expired'
    )),
  ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_payment_error TEXT;

-- Backfill existing paid users with an active subscription_id
UPDATE public.users
SET subscription_status = 'active'
WHERE subscription_id IS NOT NULL
  AND plan <> 'free'
  AND subscription_status = 'none';

CREATE INDEX IF NOT EXISTS idx_users_subscription_status
  ON public.users (subscription_status)
  WHERE subscription_status <> 'none';

-- 2. Extend public.revenue_events with provider & payment ID for idempotent ledgering
ALTER TABLE public.revenue_events
  ADD COLUMN IF NOT EXISTS provider TEXT
    CHECK (provider IS NULL OR provider IN ('razorpay', 'paypal', 'reward')),
  ADD COLUMN IF NOT EXISTS provider_payment_id TEXT,
  ADD COLUMN IF NOT EXISTS subscription_id TEXT;

-- Partial unique index prevents verify-payment + webhook race from double-recording the same payment
CREATE UNIQUE INDEX IF NOT EXISTS idx_revenue_events_provider_payment_id
  ON public.revenue_events (provider, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_revenue_events_subscription_id
  ON public.revenue_events (subscription_id)
  WHERE subscription_id IS NOT NULL;
