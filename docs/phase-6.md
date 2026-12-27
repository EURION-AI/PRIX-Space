# Phase 6 — Team Expansion

## Capabilities

- **Organizations & Membership:** Stable GitHub `org_id` identity, installation binding, invitations with SHA-256 hashed tokens and expiry, seat limit checks, last-owner removal protection, and permission audit history.
- **RBAC:** Explicit role matrix enforced on the backend (`/api/teams/orgs`): `owner`, `admin`, `maintainer`, `developer`, `viewer`, `billing_admin`.
- **Team Standards Precedence:** Organization standards > Approved repository memory > `.prix.yml` rules > User preferences.
- **Shared Billing & Analytics:** Isolated `organizations` ledger columns (never double-counted with personal `user_consumption`).

## Database Migration

- `supabase/migrations/20261227150000_phase6_team_expansion.sql` (applied to staging `ctgazscenupzczoyypsv`).
- Tables: `organizations`, `org_memberships`, `org_invitations`, `org_standards`, `org_permission_audit` (all RLS enabled, `service_role` only).
