-- Scheduled Renewal Plan Switching (Zero Double-Charge Upgrades)
-- Supports automatic next-cycle renewal plan switches for both Razorpay and PayPal
-- after a mid-cycle one-time difference upgrade.
--
-- Design invariants:
--   - Current billing cycle is paid via the one-time difference order (never double-charged).
--   - On the next billing cycle, Razorpay Card/e-Mandate and PayPal (once approved) charge
--     ONLY the single full price of the upgraded tier (`scheduled_plan` / `scheduled_amount`).
--   - Razorpay UPI Autopay mandates cannot be edited in-place via API, so we cancel the old
--     mandate at cycle end and mark `renewal_switch_status = 'manual_required'` so the user
--     is NEVER silently billed the old lower plan or double-charged.

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS renewal_switch_status TEXT,
  ADD COLUMN IF NOT EXISTS renewal_switch_plan TEXT,
  ADD COLUMN IF NOT EXISTS renewal_switch_error TEXT,
  ADD COLUMN IF NOT EXISTS renewal_approval_url TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass
      AND conname = 'users_renewal_switch_status_check'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_renewal_switch_status_check
      CHECK (
        renewal_switch_status IS NULL
        OR renewal_switch_status IN ('scheduled', 'approval_required', 'pending_retry', 'manual_required')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass
      AND conname = 'users_renewal_switch_plan_check'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_renewal_switch_plan_check
      CHECK (
        renewal_switch_plan IS NULL
        OR renewal_switch_plan IN ('starter', 'pro', 'pro_plus', 'team')
      );
  END IF;
END $$;

ALTER TABLE public.billing_checkouts
  ADD COLUMN IF NOT EXISTS scheduled_plan TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_amount INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.billing_checkouts'::regclass
      AND conname = 'billing_checkouts_scheduled_plan_check'
  ) THEN
    ALTER TABLE public.billing_checkouts
      ADD CONSTRAINT billing_checkouts_scheduled_plan_check
      CHECK (
        scheduled_plan IS NULL
        OR scheduled_plan IN ('starter', 'pro', 'pro_plus', 'team')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.billing_checkouts'::regclass
      AND conname = 'billing_checkouts_scheduled_pair_check'
  ) THEN
    ALTER TABLE public.billing_checkouts
      ADD CONSTRAINT billing_checkouts_scheduled_pair_check
      CHECK (
        (scheduled_plan IS NULL AND scheduled_amount IS NULL)
        OR (
          kind = 'subscription'
          AND scheduled_plan IS NOT NULL
          AND scheduled_amount IS NOT NULL
          AND scheduled_amount > 0
        )
      );
  END IF;
END $$;
