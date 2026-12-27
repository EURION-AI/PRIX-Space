# PRIX Architecture Overview

```mermaid
flowchart LR
  GH[GitHub App / Webhooks] --> API[PRIX Express + Probot Backend]
  UI[Next.js App Router Frontend] --> BFF[Allowlisted BFF Proxy]
  BFF --> API
  API --> DB[(Supabase PostgreSQL + RLS)]
  API --> AI[Controlled AI Dispatch + Reservations]
  API --> PAY[Razorpay / PayPal Billing]
  WRK[External Docker Worker] -->|PRIX_WORKER_TOKEN| API
```

## Subsystems
- **Core (`index.ts`, `src/`)**: PR review, fix, plan, merge resolution (`src/merge-resolver.ts` → `src/merge/{types,conflict-parser,pr-publisher}.ts`), billing routes (`src/routes/billing.ts` → `src/routes/billing/{helpers,checkout,subscription,razorpay-webhook,paypal-webhook}.ts`), eligibility, AI budget dispatch.
- **Git vs Billing Naming**: `src/checkout.ts` and `src/api-checkout.ts` are Git checkout helpers (distinct from `src/billing/checkout.ts`). `src/queue.ts` is an in-memory `p-limit` queue (distinct from `src/concurrency.ts` and Postgres `src/verification/queue.ts`).
- **Phase 1**: CI diagnosis (`src/ci-*.ts`), test proposals (`src/test-command.ts`), `.prix.yml` (`src/prix-config.ts`), follow-up triage (`src/follow-ups.ts`).
- **Phase 2**: Durable verification queue (`src/verification/*`), isolated Docker worker (`worker/*`).
- **Phase 3**: Indexing, audits (`src/intelligence/audit.ts` → `src/intelligence/audit/{types,cycles,checks,diff,report,store}.ts`), tenant-isolated memory (`src/intelligence/memory.ts`, superseding deprecated `src/memory/store.ts`), repo chat, docs, PR walkthroughs (`src/intelligence/*`).
- **Phase 4**: Connected workspaces, impact analysis, API contract checks, SQL/migration reviews, release readiness (`src/connected/*`).
- **Phase 5**: Self-healing guardrails, plan-hash-pinned implementation approval, feature completeness tracer (`src/autonomous/*`).
- **Phase 6**: Organizations, RBAC, standards precedence, permission audits (`src/teams/*`).
- **Backlog (§5)**: Guarded reports and checklists (`src/backlog/commands.ts`).
- **Frontend Dashboard (`D:\prix-frontend-old\src\components\dashboard\`)**: `VerificationJobs.tsx`, `RepoIntelligence.tsx` (split into `intelligence/{types,AuditPanel,MemoryPanel,ChatPanel,DocsPanel,IndexPanel}.tsx`), `ConnectedApps.tsx`, `AutonomousRuns.tsx`, `TeamOrganizations.tsx`, `PrixConfigEditor.tsx`, `UsageMeter.tsx`.
- **Docs**: Evaluation guide (`docs/eval.md`), production notes (`docs/production.md`), archived legacy catalog (`docs/archive/feature-catalog-legacy.md`).
- **Deferred Legacy Splits (require characterization tests first)**: `index.ts`, `src/commenter.ts`, `src/issue-planner.ts`, `src/review.ts`.
