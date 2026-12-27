# Phase 5 — Autonomous Development

## Capabilities & Commands

- `!prix heal [finding]` — bounded self-healing workflow with exact plan-hash & revision-SHA approval, max iterations/files/patch-bytes/cost limits, and duplicate-failure halt guards.
- `!prix implement` — issue-to-implementation planning tied strictly to exact base commit SHA and plan hash; requires explicit maintainer approval before execution.
- `!prix completeness [requirement]` — end-to-end feature completeness tracer across UI → API route → DB persistence (ignores mock/test files).

## Database Migration

- `supabase/migrations/20261227140000_phase5_autonomous_development.sql` (applied to staging `ctgazscenupzczoyypsv`).
- Table: `autonomous_runs` (RLS enabled, `service_role` only).
