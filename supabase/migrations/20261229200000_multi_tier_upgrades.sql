-- Multi-Tier One-Time Upgrade Support Migration
-- Additive, idempotent migration adding `from_plan` to `public.billing_checkouts`
-- so every one-time upgrade quote (starter -> pro/pro_plus/team, pro -> pro_plus/team, pro_plus -> team)
-- binds both source and target plan tiers securely at quote creation time.

ALTER TABLE public.billing_checkouts
  ADD COLUMN IF NOT EXISTS from_plan TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.billing_checkouts'::regclass
      AND conname = 'billing_checkouts_from_plan_check'
  ) THEN
    ALTER TABLE public.billing_checkouts
      ADD CONSTRAINT billing_checkouts_from_plan_check
      CHECK (from_plan IS NULL OR from_plan IN ('starter', 'pro', 'pro_plus'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.billing_checkouts'::regclass
      AND conname = 'billing_checkouts_upgrade_from_plan_check'
  ) THEN
    ALTER TABLE public.billing_checkouts
      ADD CONSTRAINT billing_checkouts_upgrade_from_plan_check
      CHECK (
        from_plan IS NULL
        OR (
          kind = 'upgrade'
          AND (
            (from_plan = 'starter' AND plan IN ('pro', 'pro_plus', 'team'))
            OR (from_plan = 'pro' AND plan IN ('pro_plus', 'team'))
            OR (from_plan = 'pro_plus' AND plan = 'team')
          )
        )
      );
  END IF;
END $$;

-- Backfill legacy Starter -> Pro upgrade quotes if any exist
UPDATE public.billing_checkouts
SET from_plan = 'starter'
WHERE kind = 'upgrade'
  AND plan = 'pro'
  AND from_plan IS NULL;
