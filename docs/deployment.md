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

*(Live production `fvqmiatjaeehiyyeptdu` has NOT been modified.)*

## Remaining Operational Steps (Not Deployed)
- Provision dedicated isolated Docker worker host (never run customer code inside the API/HF Space container).
- Configure `PRIX_WORKER_TOKEN` (32+ chars), `PRIX_API_ORIGIN`, and pin `PRIX_IMAGE`.
- Populate approved offline npm caches / Python wheels in the worker image.
- Validate live GitHub App permissions and webhooks on an authorized disposable repository.
- Verify live billing webhooks (Razorpay & PayPal) before marketing production readiness.
- Never expose `PRIX_WORKER_TOKEN`, database credentials, or internal AI budgets to frontend env vars or logs.
