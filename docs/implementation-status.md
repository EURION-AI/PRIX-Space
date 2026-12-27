# PRIX Implementation Status Tracker

> Living progress tracker synchronized with actual backend (`D:\PRIX-2027`), frontend (`D:\prix-frontend-old`), and staging database (`prix-2027` / `ctgazscenupzczoyypsv`).
>
> **Status Legend:** `Pending` · `In progress` · `Implemented` · `Tested locally` · `Applied to staging` · `Live integration verified` · `Deployed` · `Blocked`
>
> **Important:** Simulated provider tests are never labeled `Live integration verified`. Nothing is marked `Deployed` unless actually deployed.

---

## Baseline Snapshot (2026-12-27)

- **Backend baseline (`npm run test:verify`):** 29/29 suites, 319/319 tests passed, `tsc --noEmit` clean.
- **Frontend baseline (`npm test` + `npm run typecheck`):** 29/29 tests passed, `tsc --noEmit` clean.
- **Staging DB (`ctgazscenupzczoyypsv`):** PostgreSQL 17.12, 15 `public` tables (all RLS enabled), 9 applied migrations (`prix_clean_core_schema`, `003`–`008`, `test_generation_admission`, `verification_jobs`).
- **Roadmap copied to:** `docs/PRIX-product-roadmap.md` (original preserved in `d:\prix-frontend-old\PRIX-product-roadmap.md`).
- **Documentation drift noted:**
  - Local `001_prix_memory.sql` (`review_issues`, `repo_learned_rules`) is NOT applied on staging (superseded by tenant-isolated `repo_memories` in Phase 3 migration).
  - Local `002_live_additive_patch.sql` is intended for live (`fvqmiatjaeehiyyeptdu`) only and intentionally skipped on staging.
  - Remote migration timestamps for `test_generation_admission` (`20261227062119`) and `verification_jobs` (`20261227063934`) differ slightly from local filenames (`20261227061404` / `20261227062939`).

---

## Core Platform & Existing Features

| Feature | Roadmap Ref | Status | Backend Files | Frontend Files | Migrations | Commands / Endpoints | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GitHub OAuth & signed sessions | §9 | Tested locally | `src/auth/session.ts`, `src/routes/auth.ts` | `src/components/providers/AuthProvider.tsx`, `src/app/login/page.tsx` | `000` | `/api/auth/*` | Signed cookies, CSRF/origin checks |
| GitHub App installations & repo selection | §9 | Tested locally | `src/routes/github-routes.ts`, `src/eligibility.ts` | `src/app/dashboard/page.tsx` | `000` | `/api/github/*` | Personal installations; org support in Phase 6 |
| Automated & manual PR review | §1 | Tested locally | `src/review.ts`, `src/commenter.ts`, `index.ts` | `src/app/dashboard/page.tsx` | `000` | `!prix review` | Free 15/mo (5/d), Pro+ forced review |
| AI fix & issue planning | §1 | Tested locally | `src/autofix/*`, `src/issue-planner.ts`, `index.ts` | — | `000` | `!prix fix`, `!prix plan` | Shared allowances + AI spend controls |
| Merge conflict resolution | §1 | Tested locally | `src/merge-resolver.ts`, `src/merge-resolver.test.ts` | — | `008_merge_resolutions.sql` | `!prix merge [--new-pr]` | Diff3, helper PR, no force push |
| Billing (Razorpay & PayPal, Geo-IP) | §8 | Tested locally | `src/billing/*`, `src/routes/billing.ts` | `src/app/checkout/*`, `src/app/pricing/page.tsx`, `src/app/dashboard/settings/billing/page.tsx` | `003`–`007` | `/api/razorpay/*`, `/api/paypal/*`, `/api/subscription/upgrade` | Simulated provider tests only |

---

## Phase 1 — Developer Essentials

| Feature | Roadmap Ref | Status | Backend Files | Frontend Files | Migrations | Commands / Endpoints |
| --- | --- | --- | --- | --- | --- | --- |
| CI Failure Diagnosis | §3.1 | Tested locally | `src/ci-command.ts`, `src/ci-diagnostics.ts` | — | — | `!prix ci`, `!prix ci --explain` |
| Automated Test Generation | §3.2 | Applied to staging | `src/test-command.ts`, `src/proposal-validation.ts` | — | `20261227061404_test_generation_admission.sql` | `!prix test [--unit\|--integration\|--edge-cases\|--coverage]` |
| Versioned `.prix.yml` Settings | §4.2 | Tested locally | `src/prix-config.ts`, `src/routes/github-routes.ts` | `src/components/dashboard/PrixConfigEditor.tsx` | — | `!prix config`, `/api/github/config` |
| Follow-up Reviews & Triage | §4.7 | Tested locally | `src/follow-ups.ts`, `src/review.ts` | — | — | `!prix triage` |

---

## Phase 2 — Verification and Reliability

| Feature | Roadmap Ref | Status | Backend Files | Frontend Files | Migrations | Commands / Endpoints |
| --- | --- | --- | --- | --- | --- | --- |
| Durable Verification Queue | §3.3, §9 | Applied to staging | `src/verification/queue.ts`, `src/verification/routes.ts` | `src/components/dashboard/VerificationJobs.tsx` | `20261227062939_verification_jobs.sql` | `/api/verification/jobs`, `/api/verification/worker` |
| Isolated Docker Worker | §3.3, §9 | Tested locally | `worker/Dockerfile`, `worker/run.cjs`, `worker/sandbox.cjs` | — | — | Operational deployment remaining (see `docs/deployment.md`) |
| Regression & Readiness Scoring | §3.3, §4.6 | Tested locally | `src/verification/evidence.ts`, `src/verification/github.ts` | `src/components/dashboard/VerificationJobs.tsx` | `20261227062939_verification_jobs.sql` | `!prix verify [--full] [--test ID] [--publish-test UUID]`, `!prix readiness` |
| Bounded CI Repair | §3.1 | Tested locally | `src/verification/ci-repair.ts` | — | — | `!prix ci --fix`, `!prix ci --approve ID` |

**Phase 2 Operational Remaining:** Dedicated worker host, `PRIX_WORKER_TOKEN`, `PRIX_API_ORIGIN`, `PRIX_IMAGE` pinning, offline cache maintenance, live GitHub App webhook validation.

---

## Phase 3 — Repository Intelligence

| Feature | Roadmap Ref | Status | Backend Files | Frontend Files | Migrations | Commands / Endpoints |
| --- | --- | --- | --- | --- | --- | --- |
| Centralized Entitlements API | §8, §9 | Tested locally | `src/entitlements.ts` | — | — | `GET/POST /api/entitlements` |
| Repository Indexing Layer | §9 | Applied to staging | `src/intelligence/indexer.ts` | `src/components/dashboard/RepoIntelligence.tsx` | `20261227120000` | `/api/intelligence/index` |
| Full Repository Health Audits | §3.4 | Applied to staging | `src/intelligence/audit.ts` | `src/components/dashboard/RepoIntelligence.tsx` | `20261227120000` | `!prix audit [...]`, `/api/intelligence/audits` |
| Persistent Repository Memory | §4.1 | Applied to staging | `src/intelligence/memory.ts` | `src/components/dashboard/RepoIntelligence.tsx` | `20261227120000` | `!prix remember <rule>`, `/api/intelligence/memory` |
| Repository Q&A & Chat | §4.3 | Applied to staging | `src/intelligence/chat.ts` | `src/components/dashboard/RepoIntelligence.tsx` | `20261227120000` | `!prix ask <question>`, `/api/intelligence/chat` |
| Automatic Documentation | §4.4 | Applied to staging | `src/intelligence/docs.ts` | `src/components/dashboard/RepoIntelligence.tsx` | `20261227120000` | `!prix docs [...]`, `/api/intelligence/docs` |
| Automatic PR Walkthroughs | §4.5 | Applied to staging | `src/intelligence/walkthrough.ts` | — | `20261227120000` | Auto on substantial PRs |
| Phase 3 Dashboard | §7 | Tested locally | `src/intelligence/routes.ts` | `src/components/dashboard/RepoIntelligence.tsx` | `20261227120000` | `/api/intelligence/*` |

---

## Phase 4 — Connected Applications

| Feature | Roadmap Ref | Status | Backend Files | Frontend Files | Migrations |
| --- | --- | --- | --- | --- | --- |
| Connected Workspaces | §3.5 | Applied to staging | `src/connected/workspaces.ts`, `src/connected/routes.ts` | `src/components/dashboard/ConnectedApps.tsx` | `20261227130000` |
| Impact Analysis (`!prix impact`) | §3.5 | Applied to staging | `src/connected/impact.ts`, `src/connected/commands.ts` | `src/components/dashboard/ConnectedApps.tsx` | `20261227130000` |
| API Contract Analysis (`!prix contracts`) | §3.5 | Applied to staging | `src/connected/contracts.ts`, `src/connected/commands.ts` | `src/components/dashboard/ConnectedApps.tsx` | `20261227130000` |
| Database-Aware Reviews | §6.4 | Tested locally | `src/connected/database-review.ts` | — | `20261227130000` |
| Release Readiness (`!prix readiness --release`) | §6.5 | Applied to staging | `src/connected/release-readiness.ts` | — | `20261227130000` |

---

## Phase 5 — Autonomous Development

| Feature | Roadmap Ref | Status | Backend Files | Frontend Files | Migrations |
| --- | --- | --- | --- | --- | --- |
| Self-Healing PRs (`!prix heal`) | §6.1 | Applied to staging | `src/autonomous/workflows.ts`, `src/autonomous/commands.ts`, `src/autonomous/routes.ts` | `src/components/dashboard/AutonomousRuns.tsx` | `20261227140000` |
| Issue-to-Implementation (`!prix implement`) | §6.2 | Applied to staging | `src/autonomous/workflows.ts`, `src/autonomous/commands.ts`, `src/autonomous/routes.ts` | `src/components/dashboard/AutonomousRuns.tsx` | `20261227140000` |
| Feature Completeness (`!prix completeness`) | §6.3 | Tested locally | `src/autonomous/workflows.ts`, `src/autonomous/commands.ts`, `src/autonomous/routes.ts` | `src/components/dashboard/AutonomousRuns.tsx` | `20261227140000` |
| Coordinated Multi-Repo Fixes | §6 | Applied to staging | Schema + workspace binding in `autonomous_runs` | `src/components/dashboard/AutonomousRuns.tsx` | `20261227140000` |

---

## Phase 6 — Team Expansion

| Feature | Roadmap Ref | Status | Backend Files | Frontend Files | Migrations |
| --- | --- | --- | --- | --- | --- |
| GitHub Organization Installations | §9 | Applied to staging | `src/teams/routes.ts`, `src/intelligence/auth.ts` | `src/components/dashboard/TeamOrganizations.tsx` | `20261227150000` |
| Role-Based Access Control (RBAC) | §9 | Applied to staging | `src/teams/rbac.ts`, `src/teams/routes.ts` | `src/components/dashboard/TeamOrganizations.tsx` | `20261227150000` |
| Team Standards & Inheritance | §4.1, §7 | Applied to staging | `src/teams/rbac.ts`, `src/teams/routes.ts` | `src/components/dashboard/TeamOrganizations.tsx` | `20261227150000` |
| Team Billing & Shared Usage | §8 | Applied to staging | Schema `organizations` ledger isolated from personal | `src/components/dashboard/TeamOrganizations.tsx` | `20261227150000` |
| Team Analytics & Reporting | §7 | Applied to staging | `src/teams/routes.ts` (`action: "analytics"`) | `src/components/dashboard/TeamOrganizations.tsx` | `20261227150000` |

---

## Additional Roadmap Command Backlog (§5)

`!prix refactor`, `!prix optimize`, `!prix split`, `!prix rebase`, `!prix migrate`, `!prix issue`, `!prix release`, `!prix explain`, `!prix benchmark`, `!prix coverage`, `!prix reproduce`, `!prix clean`, `!prix onboarding`, `!prix checklist` — `Tested locally` in `src/backlog/commands.ts` (explicitly marked `incomplete` or `approval_required` where runtime benchmarks/approvals are required).

---

## Audit & Modularization Snapshot (2026-12-27)

- **Staging DB (`ctgazscenupzczoyypsv`):** 14 applied migrations (added `20261227160000_audit_fk_indexes.sql` / remote `20261227074150` clearing all 9 `unindexed_foreign_keys` lints; 0 health lints; 36/36 RLS-enabled tables with zero `anon`/`authenticated` grants).
- **Modular splits completed (with barrel re-exports):** `src/intelligence/audit.ts` → `audit/*`, `src/routes/billing.ts` → `routes/billing/*`, `src/merge-resolver.ts` → `merge/*`, `RepoIntelligence.tsx` → `intelligence/*`.
- **Root docs organized:** `file.md` → `docs/archive/feature-catalog-legacy.md`, `EVAL_README.md` → `docs/eval.md`, `PRODUCTION.md` → `docs/production.md`.
- **Deferred (characterization tests required before splitting):** `index.ts`, `src/commenter.ts`, `src/issue-planner.ts`, `src/review.ts`.
