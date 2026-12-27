# PRIX Deployment & Remaining Operational Work

## Database Migrations Applied to Staging (`ctgazscenupzczoyypsv`)
1. `prix_clean_core_schema`
2. `003_billing_lifecycle` → `008_merge_resolutions`
3. `20261227061404_test_generation_admission`
4. `20261227062939_verification_jobs`
5. `20261227120000_phase3_repository_intelligence`
6. `20261227130000_phase4_connected_applications`
7. `20261227140000_phase5_autonomous_development`
8. `20261227150000_phase6_team_expansion`
9. `20261227160000_audit_fk_indexes`

*(Live production `fvqmiatjaeehiyyeptdu` has NOT been modified.)*

## Verification Runner (Zero External Worker Hosting)
`!prix verify` runs directly on the repository owner's own GitHub Actions runner via `.github/workflows/prix-verify.yml` (setup PR via `!prix verify --setup`).
- No separate Docker worker host or `PRIX_WORKER_TOKEN` is required.
- Each dispatched job uses a short-lived HMAC-SHA256 token scoped strictly to one `(jobId, lease, repositoryId)` posting back to `POST /api/verification/callback`.
- Optional env vars: `PRIX_VERIFY_CALLBACK_SECRET` (defaults to `SESSION_SECRET` / `PRIX_API_SECRET`) and `PRIX_VERIFY_CALLBACK_URL` (defaults to `${APP_URL}/api/verification/callback`).
- Ensure the GitHub App has `actions: write` permission to dispatch workflows.

## Remaining Operational Steps (Not Deployed)
- Validate live GitHub App permissions (including `actions: write`) and webhooks on an authorized disposable repository.
- Verify live billing webhooks (Razorpay & PayPal) before marketing production readiness.
- Apply pending migrations (and `002_live_additive_patch.sql`) when promoting to live production DB `fvqmiatjaeehiyyeptdu`.
- Never expose callback secrets, database credentials, or internal AI budgets to frontend env vars or logs.
