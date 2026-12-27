# PRIX Testing Guide

## Backend
- `npm run test:verify` — TypeScript check (`tsc --noEmit`) + full Jest suite (`jest --ci --bail`).
- `npm run test:sandbox` — Docker sandbox isolation tests (requires `docker build -t prix-verifier:local worker`).
- `npm run test:e2e` — Full browser E2E suite (uses simulated GitHub/AI/billing providers).
- SQL rollback tests: `supabase/tests/verification.sql`, `supabase/tests/phase3_intelligence.sql`.

## Frontend
- `npm test` — BFF proxy security, allowlists, pricing invariants, and architecture checks.
- `npm run typecheck` — `tsc --noEmit`.
- `npm run build` — Production Next.js build.

Important: Simulated provider suites verify local logic and contracts, NOT live payment or GitHub production transactions.
