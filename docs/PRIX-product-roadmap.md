# PRIX product strategy and feature roadmap

> **PRIX — From pull request to production.**
> Review code. Resolve conflicts. Generate tests. Fix CI. Verify changes. Ship confidently.

**Status** · Product proposal for planning and prioritization. Commands, limits, timelines and example results below are illustrative unless explicitly described as existing behavior. The [full-stack audit](PRIX-full-stack-audit.md) separately records engineering findings and remediation.

## Contents

1. [Product direction](#1-product-direction)
2. [Competitive landscape](#2-competitive-landscape)
3. [First five capabilities](#3-first-five-capabilities)
4. [Repository intelligence](#4-repository-intelligence)
5. [Additional command backlog](#5-additional-command-backlog)
6. [Advanced workflows](#6-advanced-workflows)
7. [Dashboard](#7-dashboard)
8. [Plans and usage economics](#8-plans-and-usage-economics)
9. [Infrastructure and safeguards](#9-infrastructure-and-safeguards)
10. [Delivery roadmap](#10-delivery-roadmap)
11. [Launch criteria](#11-launch-criteria)

## 1. Product direction

**Recommendation:** Start with CI diagnosis, regression tests and verification. A developer who sees a failing check should be able to find the cause, review a small patch and see which tests prove it works, all from the same pull request. Once that workflow is reliable, extend it across related repositories and database schemas.

PRIX already has GitHub commands for review, fixes, planning and conflict resolution. Reuse those entry points, the existing eligibility checks, the model spending controls and the separate helper PR workflow. The opportunity is to make every proposed change easier to evaluate.

| Existing command | What to build on |
|---|---|
| `!prix review` | Incremental review, with persistent follow-up on earlier findings |
| `!prix fix` | Proposed code changes, paired with regression tests and measured results |
| `!prix plan` | Issue analysis, followed by an approved implementation plan |
| `!prix merge` | Conflict resolution on a separate branch, followed by verification of the combined changes |
| `!prix help` | Discoverable commands, permissions, expected usage and examples |

### Who benefits first

- **Indie developers and founders** need to see what remains unfinished in an AI-assisted application, especially across UI, API and data storage.
- **Maintainers** need fewer repeated comments, smaller fix PRs and fewer rounds of CI troubleshooting.
- **Teams** need shared standards, organization access, coordinated changes and reporting that respects repository permissions.

Track the share of eligible PRs where a maintainer accepts a suggested change and its relevant checks pass. Pair it with false-positive rate, subsequent reversions, time to green CI and cost per verified fix. A high comment count alone says little about usefulness.

## 2. Competitive landscape

The following is a snapshot of the competitor research behind this proposal. The links point to vendor material. Product availability can vary by platform and plan. Recheck before publishing comparisons or sales claims.

| Competitor | Documented capabilities | Implication for PRIX |
|---|---|---|
| [CodeRabbit finishing touches](https://docs.coderabbit.ai/finishing-touches) | Fixes, merge conflict resolution, unit tests, simplification and reusable recipes | Offer actions directly from review comments. Conflict resolution is already a competitive capability elsewhere. |
| [CodeRabbit configuration](https://docs.coderabbit.ai/reference/configuration) | Configurable pre-merge checks, risk controls, CI repair and approval behavior | Give maintainers versioned settings and clear control over automation. |
| [Greptile](https://www.greptile.com/changelog) | Context-aware feedback, integration guidance, review confidence and coding-agent handoffs | Preserve evidence and context when transferring a finding to a developer or another agent. |
| [Qodo](https://docs.qodo.ai/code-review) | Cross-repository review, specification gaps, merge risk and learned review standards | Extend impact detection into linked compatibility patches and executable contract tests. |
| [GitHub Copilot](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/copilot-code-review) | GitHub-native review, suggested changes and delegated fixes | Keep the common workflow inside GitHub, with minimal setup. |
| [Graphite](https://graphite.com/) | Stacked PRs, merge queues, CI assistance and review management | Make dependencies, ordering and the next action obvious to the reviewer. |

### Where to compete

1. **Make verification visible.** Show the relevant failing baseline, the result after the change, and anything the worker could not run.
2. **Connect related changes.** Identify which consumer breaks when a producer changes, then offer a compatible patch and a test.
3. **Make costs understandable.** Estimate usage before expensive actions and enforce a hard ceiling through retries.
4. **Keep approval with maintainers.** Default to reviewable patches, especially for billing, authentication, migrations and workflow changes.

These are differentiation hypotheses. Validate them with users before committing to expensive infrastructure.

## 3. First five capabilities

All five were rated **10/10 for potential value** in the original brainstorm. The order below reflects suggested delivery dependencies. Examples use the existing comment syntax. New commands should also support the established slash and plain-text aliases where practical.

### 3.1 CI failure diagnosis and recovery

**User story:** A contributor sees a red check and wants the first actionable cause without reading hundreds of log lines.

| Command | Expected behavior |
|---|---|
| `!prix ci` | Summarize failed jobs for the current head commit and group related failures. |
| `!prix ci --explain` | Explain the first meaningful error with file, line, workflow and suggested next step. |
| `!prix ci --fix` | Prepare a minimal helper PR after authorization and quota checks. |

Start with GitHub Actions, TypeScript errors, Jest failures and lint violations. Expand to dependency conflicts, missing configuration, Docker builds, flaky tests and deployment build errors. Distinguish code failures from provider outages, missing credentials and cancelled jobs. A single failed run is insufficient evidence of flakiness.

**Illustrative GitHub comment**

> **Build failed** · High confidence
> The user lookup can return null before the account is read at `src/routes/auth.ts:287`.
> Affected jobs — Build, TypeCheck and Unit Tests.
> [ ] Explain the failure
> [ ] Generate a fix PR
> [ ] Add a regression test

Link to the exact job and commit. Redact secrets before model processing. Treat logs as untrusted input. Never fix a failure by silently skipping a test, weakening a check or changing permissions. Allow opt-in automation per workflow only after manual diagnosis proves reliable.

**Acceptance:** Duplicate job notifications produce one report. A superseded commit cannot receive a stale patch. Missing logs produce a clear unavailable result. A repair names the failing check it intends to restore.

### 3.2 Automated test generation

| Command | Scope |
|---|---|
| `!prix test` | Detect the test framework and generate tests for changed behavior. |
| `!prix test --unit` | Focus on individual functions and components. |
| `!prix test --integration` | Exercise boundaries such as HTTP handlers and isolated database fixtures. |
| `!prix test --edge-cases` | Target invalid inputs, missing values, boundaries and error paths. |
| `!prix test --coverage` | Measure coverage when tooling exists and suggest uncovered paths. |

Detect Jest, Vitest, Pytest and existing conventions before generating files. Prefer native assertions, existing fixtures and the project's package manager. Include successful, negative and boundary cases. When fixing a bug, demonstrate that the regression test fails for the expected reason on the original revision and passes after the patch.

Run tests in isolation. Open a separate test PR for validated tests. Show failing proposals separately so the user can distinguish a genuine product bug from a broken generated test.

| Example report metric | Illustrative result |
|---|---:|
| Generated | 34 |
| Passed | 32 |
| Requiring investigation | 2 |
| Coverage before / after | 61% / 87% |
| Previously uncovered edge cases | 12 |

Only publish measured coverage from comparable runs with the same scope and instrumentation. Report unavailable coverage explicitly. Avoid tests that merely restate the implementation, mock the behavior under test or pass without a meaningful assertion.

**Acceptance:** Existing test conventions are preserved, failure output is reproducible, and the report links the tests to the changed behavior.

### 3.3 Verification of proposed changes

Use `!prix verify` for focused validation and `!prix verify --full` for the configured full suite. Offer it after fix, merge, test generation and CI repair.

1. Pin the baseline and candidate commits. Record the runtime, dependency lockfile and commands.
2. Create equivalent isolated environments and install dependencies under the execution policy.
3. Compile, type-check and run relevant existing tests on both revisions.
4. Apply the same regression test to both when feasible.
5. Classify failures as pre-existing, introduced, resolved, flaky or inconclusive.
6. Publish results with evidence and the exact scope that was checked.

| Illustrative check | Result |
|---|---|
| Compilation and type checking | Passed |
| Existing suite | 191/191 passed |
| New regression tests | 8/8 passed |
| Original issue | Reproduced on baseline, resolved on candidate |
| Newly observed failures | 0 |

A timeout, unsupported framework or unavailable external service must remain visible. Passing tests establish only what was exercised. For a merge resolution, include both input SHAs and the resulting merge commit. Recheck freshness before publishing.

**Acceptance:** A baseline failure is distinguishable from a new failure. Incomplete runs cannot earn a full verification badge.

### 3.4 Full repository health audit

Commands: `!prix audit`, `!prix audit --performance`, `!prix audit --dependencies`, `!prix audit --database`, `!prix audit --architecture`.

| Area | Examples |
|---|---|
| Code quality | Duplicate logic, unreachable code and excessive complexity |
| Performance | Repeated queries, redundant rendering and inefficient loops |
| Reliability | Race conditions, stale state, unhandled exceptions and retry gaps |
| Database | Missing supporting indexes and inconsistent migrations |
| Architecture | Circular dependencies and tightly coupled modules |
| Dependencies | Unused or outdated packages and incompatible versions |
| Testing | Critical paths missing meaningful assertions |
| Maintainability | Oversized functions and inconsistent abstractions |

Produce a downloadable Markdown report. Each finding should include severity, confidence, file and line references, impact, reproduction steps, a recommended fix and a verification method. Separate confirmed defects from hypotheses. Let maintainers select findings for GitHub issue creation.

Offer scheduled weekly scans with incremental analysis, periodic full refreshes and explicit cost ceilings. Show newly found, resolved and unchanged items. Skip unchanged artifacts where the dependency graph permits.

**Acceptance:** Repeated scans keep stable finding identities. Reports identify the revision and excluded paths. Issue creation is opt-in and deduplicated.

### 3.5 Cross-repository intelligence

**Example workspace:** `PRIX-2027` as API producer, `prix-frontend-old` as consumer and an authorized Supabase schema snapshot as the data contract.

| Command | Purpose |
|---|---|
| `!prix impact` | Trace affected components within the current repository. |
| `!prix impact --cross-repo` | Follow explicitly approved relationships to other repositories. |
| `!prix contracts` | Compare producer and consumer expectations and propose contract tests. |

Check route paths, HTTP methods, status codes, query parameters, request and response shapes, nullability, shared types, authentication cookies, environment variable names, schema dependencies and deployment order. Begin with declared OpenAPI specifications or TypeScript types. Label inferred relationships with confidence and evidence.

**Hypothetical example:** An API PR renames a usage field. These references illustrate report formatting only.

| Consumer | Example location | Impact |
|---|---|---|
| Frontend authentication | `AuthProvider.tsx:84` | Required profile field missing |
| Dashboard | `UsageMeter.tsx:42` | Incorrect usage calculation |
| Billing | `billing/page.tsx:193` | Subscription state rendered incorrectly |

Offer a backward-compatible producer patch, a linked consumer PR and a contract test. Suggest expanding the producer contract first, migrating consumers second and removing the old field only after adoption is confirmed.

**Acceptance:** Every dependency is explicitly authorized. A public PR never receives private repository details. If access is incomplete, disclose the coverage limitation without revealing inaccessible resources. Revalidate permissions before each read or write.

## 4. Repository intelligence

### 4.1 Persistent repository memory

Let maintainers teach PRIX conventions explicitly and review suggestions inferred from repeated decisions.

```text
!prix remember We use pnpm instead of npm.
!prix remember All billing mutations require transactions.
!prix remember Never modify generated files.
```

Store approved coding conventions, architecture decisions, library preferences, business rules and recurring mistakes. Treat accepted or rejected suggestions as signals for review. A contributor's comment must never become a permanent rule without authorization.

Provide a dashboard to inspect, edit, expire, export and delete memories. Show who approved each rule, where it applies and which finding it influenced. Scope memory by installation and repository. Keep persistent memory disabled until storage isolation and retention controls are tested.

### 4.2 Versioned repository settings

Propose a root-level `.prix.yml` with a dashboard editor that opens a configuration PR. Illustrative schema:

```yaml
language: en
review:
  enabled: true
  severity: medium
  auto_review: true
  review_drafts: false
features:
  test_generation: true
  ci_analysis: true
  merge_resolution: true
ignore:
  - "dist/**"
  - "lib/**"
  - "**/*.generated.ts"
rules:
  - "Use strict TypeScript"
  - "All database mutations require transactions"
  - "Every new endpoint requires tests"
automation:
  auto_fix: false
  auto_merge: false
```

Validate the schema, flag unknown settings and show the effective configuration. Use trusted base-branch settings for actions on incoming PRs. Changes in a proposed branch must never grant that branch additional privileges. Enforce account entitlements, organization policies and mandatory safety rules independently. Keep automatic merging disabled until explicit branch-protection integration is available.

### 4.3 Repository questions

```text
!prix ask How does authentication work?
!prix ask Where is payment verification handled?
!prix ask What would break if I removed this function?
!prix ask Explain the architecture of this repository.
```

Return revision-pinned references, line ranges, relevant dependencies, call chains and a diagram where helpful. Distinguish direct evidence from inference. If context is incomplete, name the missing information. Start in GitHub comments and later offer dashboard chat with the same permission checks.

### 4.4 Automatic documentation

| Command | Deliverable |
|---|---|
| `!prix docs` | Documentation gap analysis and suggested updates |
| `!prix docs --readme` | Setup, usage, configuration and contribution instructions |
| `!prix docs --api` | API reference and proposed OpenAPI changes |
| `!prix docs --architecture` | Module relationships, data flow and Mermaid diagrams |
| `!prix docs --changelog` | Release notes grouped by user-visible changes |

Also support JSDoc, docstrings, contributor guides and environment variable names with safe placeholders. Detect stale docs after a code change. Preserve manually maintained sections and never copy secret values into generated files.

### 4.5 PR walkthroughs

For substantial changes, provide an executive summary, file-by-file explanation, architectural changes, potential breaking changes, estimated review effort and recommended tests. Collapse lengthy detail and update the same summary after new commits.

```mermaid
flowchart LR
    A[Checkout] --> B[Backend API]
    B --> C[Payment provider]
    C --> D[Webhook]
    D --> E[Billing ledger]
    E --> F[Supabase]
    F --> G[Dashboard]
```

Link each important diagram node to the code or contract that supports it. Avoid diagrams for trivial changes.

### 4.6 Merge readiness

Use an explainable score alongside the underlying evidence. Proposed weights:

| Category | Weight |
|---|---:|
| Correctness | 30% |
| CI and tests | 25% |
| Compatibility | 20% |
| Maintainability | 15% |
| Documentation | 10% |

An illustrative 82/100 report might show a successful build, no open critical findings and compatible APIs, with missing regression coverage, two unresolved threads and a migration requiring review. Display hard blockers separately. If required evidence is missing, mark the assessment incomplete. A high score must never override branch protections or failed required checks.

### 4.7 Follow-up reviews

Build on incremental review by associating each finding with its rule, affected symbol, code context and original discussion. Track findings across line moves and file renames. Reopen a finding when the same behavior returns.

**Example:** 7 resolved, 2 partially resolved, 1 unresolved, 3 new and 12 duplicate comments suppressed.

Support false positive, intentional behavior, fixed, accepted technical debt and repository-specific suppression. Require a reason and optional expiry for suppressions. Preserve history and make suppressions reversible. Measure reviewer agreement and incorrect closures.

## 5. Additional command backlog

| Proposed command | User outcome | Guardrail or proof |
|---|---|---|
| `!prix refactor` | Simplify complicated code while preserving behavior | Run characterization tests before and after. |
| `!prix optimize` | Improve a measured performance bottleneck | Show comparable benchmark data. |
| `!prix split` | Break an oversized PR into reviewable changes | Show dependencies and preserve the original branch. |
| `!prix rebase` | Prepare an updated branch against the latest base | Create a separate branch and avoid force-pushing. |
| `!prix migrate` | Plan and implement framework or dependency upgrades | Surface breaking changes and a rollback plan. |
| `!prix issue` | Turn selected findings into GitHub issues | Preview, confirm and deduplicate. |
| `!prix release` | Draft release notes and recommend a version | Require explicit approval before publishing. |
| `!prix explain` | Explain a selected code section | Cite exact lines and callers. |
| `!prix benchmark` | Compare runtime and resource usage | Record environment, repetitions and variance. |
| `!prix coverage` | Find untested changed lines and branches | Distinguish missing reports from zero coverage. |
| `!prix reproduce` | Create a minimal reproduction and regression test | Show the intended failure on the baseline. |
| `!prix clean` | Find unused imports, files and redundant code | Protect dynamic imports and generated assets. |
| `!prix onboarding` | Give new contributors a repository-specific guide | Validate setup steps in a clean environment. |
| `!prix checklist` | Produce a PR-specific manual test plan | Include expected outcomes and environment assumptions. |

## 6. Advanced workflows

### 6.1 Self-healing pull requests

`!prix heal` combines review, reproduction, repair and verification. Start with a single selected finding. Require explicit approval for additional scope.

```mermaid
flowchart TD
    A[PR opened] --> B[Review and confirm a finding]
    B --> C[Generate regression test]
    C --> D[Prepare minimal patch]
    D --> E[Run isolated verification]
    E --> F{Checks passed?}
    F -->|Yes| G[Open verified helper PR]
    G --> H[Maintainer reviews]
    F -->|No| I{Retry budget available?}
    I -->|Yes| D
    I -->|No| J[Stop and report remaining failures]
```

Limit iterations, wall time, model spending and changed files. Stop on stale commits, revoked access, repeated identical failures or unverified assumptions. Never merge automatically by default. Provide a clear record of what was tried and what still requires a human.

### 6.2 Issue-to-implementation agent

`!prix implement` extends issue planning into an approved draft PR.

1. Read the issue and identify acceptance criteria and unresolved questions.
2. Inspect relevant files, tests and dependencies.
3. Produce a plan, scope, cost estimate and proposed verification steps.
4. Obtain maintainer approval tied to that plan and revision.
5. Implement the smallest approved change in an isolated workspace.
6. Add regression tests and run verification.
7. Open a draft PR with evidence, limitations and remaining decisions.

Require fresh approval if the scope changes materially. Start with bounded tasks such as documentation updates and single-module fixes. Defer complex migrations and coordinated releases until recovery and approval paths are proven.

### 6.3 Feature completeness review

`!prix completeness` addresses a common problem in AI-assisted development. A feature can look finished while an essential step is disconnected.

Trace a user action through UI, event handler, client request, backend route, authorization, persistence and visible result. Compare that path with the linked issue or acceptance criteria.

Look for placeholder implementations, hardcoded mocks, disconnected buttons, settings that never persist, missing endpoints, duplicate logic, nonexistent dependencies, mismatched types and tests that do not exercise the promised outcome.

**Example:** A billing toggle updates React state and shows success, but never saves the preference. The report should identify the missing request, the expected persistence behavior and a reload test that exposes the problem.

Classify each requirement as demonstrated, partially demonstrated, missing or unverified. Avoid reporting intentionally mocked fixtures as production defects.

### 6.4 Database-aware reviews

Start with migrations and checked-in schema artifacts. Later support authorized read-only schema connections. Prioritize Supabase and PostgreSQL, then Prisma and Drizzle schema support and MySQL.

Check for unknown columns, type drift, missing constraints, inconsistent counters, incompatible migrations and potentially missing indexes. Require query evidence before presenting an index recommendation as confirmed. Compare application expectations with both the current and proposed schema.

Default to metadata only. Keep credentials outside prompts and logs. Isolate each project's schema and permit disconnection and deletion. No automatic DDL or production data changes during review.

### 6.5 Release readiness

`!prix readiness` aggregates evidence across a release. Unlike a single PR score, it considers the target environment, dependencies and coordinated rollout.

| Area | Evidence to collect |
|---|---|
| Build and tests | Revision, build result, required checks and changed-code coverage |
| Authentication | Callback configuration, session lifecycle and sign-out tests |
| Billing | Sandbox checkout, replay, cancellation and entitlement consistency |
| Database | Applied migrations, compatible rollout order and recovery procedure |
| APIs | Contract checks across authorized consumers |
| Environment | Required settings present, with values redacted |
| Reliability | Error handling, retries and dependency failure behavior |
| Operations | Deployment status, monitoring, alerts and rollback ownership |

Produce a report grouped by release blockers, recommended follow-ups and manual checks. A sandbox result must remain clearly labeled. Include evidence timestamps and invalidate stale results after relevant changes.

## 7. Dashboard

Make the dashboard useful during a run and after it finishes. Start with a repository selector, task history and a clear breakdown of remaining usage.

| Priority | Feature | Main interaction |
|---|---|---|
| High | Live task progress | See current step, elapsed time, budget and cancellation options. |
| High | Searchable review history | Filter by repository, PR, severity, status and date. |
| High | Repository configuration | Preview effective settings and propose a configuration PR. |
| High | Per-feature usage | See consumed, reserved and remaining units by operation and reset date. |
| High | Repository health trends | Compare confirmed regressions, resolved findings and coverage over time. |
| Medium | Accepted and rejected suggestions | Inspect feedback, false positives and recurring issues. |
| Medium | Connected workspaces | Manage dependency relationships, permissions and contract sources. |
| Medium | Scheduled audits | Set frequency, limits, recipients and a pause option. |
| Medium | Team invitations | Manage roles, seats and repository access. |
| Medium | Standards editor | Review learned rules, permissions, exceptions and change history. |
| Medium | Downloadable reports | Export selected findings and verification results as Markdown. |
| Medium | Notification preferences | Choose events, frequency and delivery channels. |
| Lower | Estimated time saved | Publish assumptions and allow users to correct estimates. |
| Lower | Custom branding | Configure approved team names and presentation. |

### Example task view

```text
PRIX Agent — PR #184
✓ Repository fetched
✓ Dependencies analyzed
✓ 14 affected files identified
✓ 6 findings confirmed
✓ 4 regression tests generated
… Running verification
○ Preparing helper PR

Elapsed time: 42 seconds
```

Show queued, running, waiting for approval, cancelled, failed, partially completed and completed states. Reconnect to the same task after refresh. Show a safe failure reason, remaining work and whether a retry consumes additional units. Keep raw prompts, provider credentials, internal spending limits and private logs out of the browser.

## 8. Plans and usage economics

### Current baseline from the audit

Preserve current customer entitlements during experiments. Confirm the effective configuration before changing pricing or marketing.

| Plan | Monthly admission baseline | Repository access |
|---|---|---|
| Free | 15 reviews, maximum 5 per day, plus 3 fixes and 3 plans | First five selected public repositories |
| Starter | 400 combined reviews and fixes plus 50 plans | Public repositories |
| Pro | 1,000 combined operations | Personal public and private repositories |
| Pro+ | 1,500 combined operations | Personal public and private repositories |
| Team | 3,000 combined operations | Personal public and private repositories at the audited baseline |

Merge resolution currently shares the fix allowance. The existing Team tier needs organization installation support, membership management, permission boundaries and shared accounting before marketing pooled team capabilities.

### Proposed availability

**Included** means available within plan limits. **Limited** and **Trial** require explicit caps before launch. A dash means unavailable in this proposal. These are planning choices, not current product commitments.

| Feature | Free | Starter | Pro | Pro+ | Team |
|---|---|---|---|---|---|
| AI reviews | Included | Included | Included | Included | Included |
| AI fixes | Limited | Included | Included | Included | Included |
| Issue planning | Limited | Included | Included | Included | Included |
| Merge resolution | Limited | Included | Included | Included | Included |
| Test generation | Trial | Included | Included | Included | Included |
| CI failure analysis | Basic | Included | Included | Included | Included |
| Repository chat | Limited | Included | Included | Included | Included |
| Private repositories | — | — | Included | Included | Included |
| Full repository audits | — | Limited | Included | Included | Included |
| Automated CI fixes | — | — | Included | Included | Included |
| Persistent memory | — | — | Included | Included | Included |
| Verified fixes | — | — | Included | Included | Included |
| Cross-repository analysis | — | — | Limited | Included | Included |
| Scheduled audits | — | — | — | Included | Included |
| Issue implementation | — | — | — | Limited | Included |
| Database-aware reviews | — | — | — | Included | Included |
| Organization support | — | — | — | — | Included |
| Shared coding standards | — | — | — | — | Included |
| Team analytics | — | — | — | — | Included |

### Illustrative weighted usage model

Large executions may cost substantially more than short reviews. Measure these proposed weights alongside the existing counters before considering any customer-facing change.

| Operation | Suggested credits |
|---|---:|
| Simple question | 1 |
| Incremental review | 1 |
| Full PR review | 2 |
| Issue plan | 2 |
| AI fix | 3 |
| Merge resolution | 3 |
| Test generation | 4 |
| CI repair | 5 |
| Verified fix | 6 |
| Full repository audit | 15–30 |
| Issue implementation | 20–50 |

**Example:** A full review, one test-generation request and a separate verified fix would use 12 illustrative credits. If a verified fix includes its own test generation, show one bundled price and avoid charging separately for the included step.

Measure input and output tokens, provider cost, worker CPU and memory time, storage, cache reuse, retries and support overhead. Compare median and high-percentile cost by operation and repository size. Keep actual dollar spending controls independent of the customer-facing allowance.

Before any rollout, define the following:

- Which steps are bundled, when usage is reserved and when it settles.
- How cancellations, provider failures and interrupted runs affect usage.
- The maximum charge for variable work, displayed before approval.
- How concurrent jobs compete for the last available unit.
- How renewals, downgrades, expired subscriptions and membership changes affect running tasks.
- Whether current subscribers retain existing limits and how a future change would be communicated.

## 9. Infrastructure and safeguards

| Foundation | Design requirement | Validation |
|---|---|---|
| Durable job queue | Persist task identity, lease, attempts, cancellation and result. Deduplicate webhook retries. | Restart a worker mid-task and confirm one result and one accounting event. |
| Isolated execution | Run customer code in disposable workers outside the Hugging Face application container. Limit time, CPU, memory, disk and network. | Confirm workers have no application secrets or privileged host access. |
| Repository indexing | Index authorized revisions and track dependency edges with provenance. | Disconnection invalidates access to stored context. |
| Incremental caching | Key results by revision, configuration, dependency lockfile and relevant tool versions. | A changed dependency invalidates affected results. |
| Operation budgets | Reserve capacity before dispatch and enforce model and worker ceilings through retries. | Parallel requests cannot overspend the last allowance. |
| Live progress | Persist step updates and provide cancellation and reconnection. | A refreshed dashboard resumes the same job. |
| Central entitlements | Enforce eligibility in the backend and share an explicit capability response with the UI. | Direct API calls and GitHub comments follow identical policy. |
| Evaluation benchmarks | Maintain representative bug, clean-code and regression fixtures. | Compare useful findings, incorrect suggestions and patch quality between versions. |
| Organization authorization | Bind actor, installation, repository and role at each privileged action. | Removed members cannot start or publish work. |
| Retention controls | Minimize stored code and logs, document retention and support deletion. | Confirm expiry and permission revocation cover caches and exports. |

### Execution boundaries

- Treat repository files, build output and comments as untrusted. A model suggestion cannot authorize a privileged action.
- Keep GitHub write credentials in a separate publishing service. Give workers only the minimum read access required. Review generated patches before publication.
- Never run customer install scripts or test suites in the API process. Prefer disposable workers with explicit dependency access and no unrestricted outbound networking.
- Use test databases and sandbox payments for generated integration tests. Require separate authorization for any real external side effect.
- Recheck repository selection, plan, installation and source SHAs before expensive work and before publication. Stop when authorization changes.
- Use opt-in writes, separate helper branches and human approval for sensitive changes. Avoid force pushes. Distinguish a failed comment update from a failed patch.
- Keep database migrations additive where possible. Test rollback and compatibility with the previous application version.

## 10. Delivery roadmap

### Top ten investments

| Rank | Feature | Business value | Why it belongs here |
|---:|---|---|---|
| 1 | `!prix ci` | Extremely high | Addresses an immediate failure developers already see. |
| 2 | `!prix test` | Extremely high | Makes fixes reproducible and helps maintainers accept patches. |
| 3 | `!prix verify` | Extremely high | Demonstrates the effect of proposed fixes. |
| 4 | `.prix.yml` | Very high | Gives maintainers control over scope and automation. |
| 5 | `!prix audit` | Extremely high | Extends value beyond recently changed files. |
| 6 | Follow-up tracking and memory | Very high | Reduces repeated feedback and captures project conventions. |
| 7 | Cross-repository intelligence | Extremely high | Connects frontend, backend and schema changes. |
| 8 | Organization and Team support | Very high | Enables real multi-user adoption and shared policy. |
| 9 | `!prix readiness` | Very high | Consolidates release evidence and unresolved blockers. |
| 10 | `!prix implement` | Extremely high | Extends planning into execution once safeguards are mature. |

### Proposed phases

Estimates assume one developer reusing existing infrastructure. They are rough planning ranges, not delivery commitments. Re-estimate after validating worker isolation and operating costs. The phases group related work, while the ranking above reflects product value.

| Phase | Deliverables | Rough effort | Exit condition |
|---|---|---|---|
| 1. Developer essentials | CI diagnosis, test generation, configuration and follow-ups | 2–4 weeks | Explain real failures and produce reviewable tests on representative projects. |
| 2. Verification and reliability | Isolated execution, regression checks, readiness scoring and progress UI | 3–5 weeks | Baseline comparisons, cancellation and budget enforcement work reliably. |
| 3. Repository intelligence | Full audits, memory, chat, documentation and walkthroughs | 3–5 weeks | Findings are traceable, deduplicated and permission-scoped. |
| 4. Connected applications | Cross-repository analysis, contract tests and database awareness | 4–8 weeks | Demonstrate a producer change, affected consumer and verified compatibility patch. |
| 5. Autonomous development | Issue implementation, self-healing workflows and coordinated fixes | 6–10 weeks | Approval, retry limits, stale-commit checks and recovery are proven. |
| 6. Team expansion | Organizations, roles, shared standards, reporting and administration | 3–6 weeks | Validate member removal, shared usage and repository isolation. |

Begin organization authorization design early, before enabling any shared workspace. Start Phase 1 with diagnosis and patch proposals. Delay executing customer code until the isolation requirements from Phase 2 are in place.

### First release recommendation

Ship a narrow `!prix ci` beta for GitHub Actions on selected repositories. Start with read-only diagnosis of TypeScript, Jest and lint failures. Return one updated comment with the failing job, evidence, likely root cause and suggested next step.

1. Create fixtures for a genuine regression, a pre-existing failure, a missing dependency, a cancelled run, a flaky result and unavailable logs.
2. Associate each result with the exact workflow run and head SHA. Check permissions before reading logs.
3. Redact sensitive output, identify the first actionable failure and group cascading errors.
4. Add idempotent comment updates and a feedback control for incorrect diagnoses.
5. Compare against maintainer assessments. Review cost and latency before enabling automatic triggers.
6. Introduce repair proposals only after the verification worker and approval flow are ready.

## 11. Launch criteria

| Scenario | Expected outcome |
|---|---|
| Same webhook delivered twice | One job, one published result and one usage settlement |
| Two requests compete for the last unit | Only the eligible request is admitted |
| Repository deselected or member removed mid-run | Subsequent privileged work stops |
| Head or base changes during analysis | Result marked stale and publication withheld |
| Existing failure on the base branch | Report identifies the baseline failure |
| Worker times out or required checks are missing | Verification marked incomplete |
| Proposed patch suppresses a failing check | Review flags the change and withholds verified status |
| Private dependency referenced by a public PR | No private code, paths or repository identity disclosed |
| Job interrupted after a helper PR is created | Recovery links the existing PR without creating another |
| User cancels or plan expires | Work stops according to published policy and reservations reconcile |
| Pricing or plan changes | Dashboard, API, GitHub admission and billing records agree |
| Provider or execution environment unavailable | Report explains the limitation without claiming success |

### Metrics to review after each beta

- **Adoption:** eligible repositories using the feature, repeat use and time to first useful result.
- **Quality:** confirmed diagnoses, false positives, duplicate suggestions, accepted patches and subsequent reversions.
- **Verification:** reproductions that fail before and pass after the patch, incomplete runs and newly introduced failures.
- **Reliability:** queue latency, completion time, cancelled tasks, stale results and retry recovery.
- **Economics:** median and high-percentile cost per operation, cost per accepted verified fix and budget overruns.
- **Trust:** permission errors, data exposure incidents, unexplained charges and requests for manual intervention.

Set numeric targets after measuring a baseline. Block rollout for unauthorized writes, cross-repository disclosure, duplicate charging or false claims of successful verification.

**Decision to revisit after the first beta:** Do maintainers act on the diagnosis and reach green CI faster? If yes, prioritize test generation and verified repairs. If the reports are noisy, improve evidence selection and duplicate suppression before expanding automation.
