# Phase 4 — Connected Applications

## Overview

Phase 4 connects related producer/consumer repositories and read-only database schema metadata inside explicit authorized workspaces.

## Capabilities & Commands

- `!prix impact [--cross-repo]` — traces affected files across local and explicitly approved workspace repositories; redacts private repo details from public PR comments.
- `!prix contracts` — compares producer routes vs. consumer expectations, generates contract test stubs, and proposes expand-and-contract rollout order.
- `!prix readiness --release [--prod]` — release-level readiness check separating blockers, missing evidence, follow-ups, and manual checks (distinguishing sandbox vs. live evidence).
- Database-aware reviews (`POST /api/connected/analyze` `action: "db-review"`) — checks SQL/Supabase migrations for missing RLS, `SECURITY DEFINER`, deprecated `auth.role()`, destructive DDL, schema drift, and query-evidence-gated index recommendations.

## Database Migration

- `supabase/migrations/20261227130000_phase4_connected_applications.sql` (applied to staging `ctgazscenupzczoyypsv`).
- Tables: `connected_workspaces`, `workspace_repositories`, `workspace_schema_sources`, `workspace_contract_checks`, `release_readiness_reports` (all RLS enabled, `service_role` only).
