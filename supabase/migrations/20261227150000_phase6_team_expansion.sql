-- Phase 6: Team Expansion, Organizations, RBAC, Standards & Shared Usage (additive, backend-only RLS)

CREATE TABLE IF NOT EXISTS public.organizations (
  org_id bigint PRIMARY KEY,
  installation_id bigint UNIQUE,
  org_login text NOT NULL,
  display_name text NOT NULL,
  plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free','starter','pro','pro_plus','team')),
  subscription_id text,
  subscription_provider text CHECK (subscription_provider IS NULL OR subscription_provider IN ('razorpay','paypal')),
  subscription_status text NOT NULL DEFAULT 'none',
  seat_limit integer NOT NULL DEFAULT 5 CHECK (seat_limit >= 1),
  monthly_grand_total integer NOT NULL DEFAULT 0 CHECK (monthly_grand_total >= 0),
  ai_budget_cap_usd numeric(10,4) NOT NULL DEFAULT 0 CHECK (ai_budget_cap_usd >= 0),
  ai_spend_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (ai_spend_usd >= 0),
  ai_reserved_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (ai_reserved_usd >= 0),
  last_reset_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.org_memberships (
  org_id bigint NOT NULL REFERENCES public.organizations(org_id) ON DELETE CASCADE,
  github_id bigint NOT NULL,
  username text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','admin','maintainer','developer','viewer','billing_admin')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  invited_by_id bigint,
  joined_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, github_id)
);
CREATE INDEX IF NOT EXISTS idx_org_memberships_user
  ON public.org_memberships(github_id, status);

CREATE TABLE IF NOT EXISTS public.org_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id bigint NOT NULL REFERENCES public.organizations(org_id) ON DELETE CASCADE,
  github_login text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','maintainer','developer','viewer','billing_admin')),
  token_hash text UNIQUE NOT NULL,
  invited_by_id bigint NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','revoked','expired')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_org_invitations_org
  ON public.org_invitations(org_id, status, expires_at);

CREATE TABLE IF NOT EXISTS public.org_standards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id bigint NOT NULL REFERENCES public.organizations(org_id) ON DELETE CASCADE,
  repository_id bigint,
  category text NOT NULL DEFAULT 'convention',
  rule_text text NOT NULL,
  priority_level integer NOT NULL DEFAULT 100,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  approved_by_id bigint,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_org_standards_org
  ON public.org_standards(org_id, status, repository_id);

CREATE TABLE IF NOT EXISTS public.org_permission_audit (
  id bigserial PRIMARY KEY,
  org_id bigint NOT NULL REFERENCES public.organizations(org_id) ON DELETE CASCADE,
  actor_id bigint NOT NULL,
  actor_login text NOT NULL,
  target_github_id bigint,
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_org_perm_audit_org
  ON public.org_permission_audit(org_id, created_at DESC);

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_standards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_permission_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON
  public.organizations,
  public.org_memberships,
  public.org_invitations,
  public.org_standards,
  public.org_permission_audit
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.organizations,
  public.org_memberships,
  public.org_invitations,
  public.org_standards,
  public.org_permission_audit
TO service_role;
