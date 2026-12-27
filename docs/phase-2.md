# Phase 2 – verification and reliability

## Using verification

On an open pull request in a selected personal repository, a writer, maintainer or admin can run the following commands. The installation owner must have Pro, Pro+ or Team and available usage. Organization workspaces are outside this release.

| Comment | Result |
| --- | --- |
| `!prix verify` | Compare the PR base SHA with the head SHA. Focus on up to 12 matching test filenames, falling back to the suite. Focused mode never awards full verification. |
| `!prix verify --full` | Run the configured suite on both revisions. Use this on fix, merge and CI repair helper PRs. Merge reports also reference the original input SHAs when available. |
| `!prix verify --full --test 123` | After reviewing a PRIX test proposal, pass the number following `#issuecomment-` in its link. Replay that test on both revisions in addition to the suite. |
| `!prix readiness` | Retrieve the most recent assessment within 24 hours without another charge. Rechecks authorization, revisions, proposal and external check outcomes. Changed evidence requires a new verification. |
| `!prix verify --publish-test JOB_UUID` | Explicitly approve publication from a full verified report within 24 hours. Copies the checked proposal to a separate draft PR against the same-repository head after rechecking the comment, path, permissions and CI. |
| `!prix ci --fix` | Request a paid, one-line TypeScript or ESLint repair proposal for a supported diagnosis. This uses the fix allowance and AI budget. |
| `!prix ci --approve 123` | Approve that PRIX repair comment for a same-repository draft. Run full verification on the new PR. |

A verification consumes one monthly operation at queue admission, including when later cancelled, timed out or inconclusive. Duplicate deliveries, rejected requests and internal retries consume no additional operations. Only one active job per PR is allowed. An offline controller blocks admission. Dashboard → Verification shows the latest 20 jobs from selected repositories. The owner can cancel waiting or running jobs. Cancellation invalidates the lease immediately. The next heartbeat stops active work. Refreshing the browser reconnects to persisted state. A failed GitHub comment update does not discard the dashboard report.

## Repository settings

PRIX reads the base revision of `.prix.yml`. Example for a project that publishes GitHub checks with these exact names:

```yaml
verification:
  enabled: true
  runner: jest
  build: true
  coverage: true
  required_checks: [build, unit]
  maintainability_check: lint
  documentation_check: docs
```

The default runner is `auto`. Choose one of `node`, `jest`, `vitest` or `pytest` explicitly for mixed repositories. Verification is enabled by default when a worker is online. A detected npm build or Python compilation runs automatically. Coverage defaults off and requires full mode. Use root-level projects with npm lockfiles for Node dependencies or requirements.txt with preloaded Python wheels. A single run covers one runner. Additional workspaces, external services and arbitrary custom commands are outside this runner's scope.

## Interpreting a report

- Every revision runs in its own disposable environment from the same image digest. Changed test files (up to six) and an approved proposal are replayed on both sides after the native suite. The report identifies the selected commands, commits, image, runtime and dependency file hashes.
- A failure triggers one fresh replay of that revision. Stable outcomes distinguish introduced, pre-existing and resolved failures. Inconsistent failures, missing dependencies, missing test counts, skipped cases or fewer candidate tests can make a result inconclusive. A focused pass does not establish full suite success.
- Line coverage appears only for passing samples with matching test counts and dependency hashes and measurements on both sides. This is suite coverage. A changed test set or different instrumentation can affect the comparison.
- Readiness uses 30 points for correctness, 25 for CI and tests, 20 for compatibility, 15 for maintainability and 10 for documentation. Missing category evidence stays unassessed. Configure the last two check names to supply evidence. Failures and warnings remain visible independently of points. Truncated file lists, changed validation configuration and possible test suppression prevent a full badge.
- GitHub checks and commit statuses are sampled at report time. Configure required names explicitly. Branch protection remains authoritative. Repository-controlled tests and logs can misrepresent behavior. Always review the patch and check current CI before merging. No score triggers publication or merging.

## Operator checklist

1. Apply the Phase 1 migrations and `supabase/migrations/20261227062939_verification_jobs.sql` in order. Use the backend database role. The two verification tables have RLS and no browser grants. Run `supabase/tests/verification.sql` against staging in its rollback transaction.
2. Deploy the API and frontend together. Keep the worker endpoint off the BFF. Grant the GitHub App read access to contents, checks, statuses and Actions, plus PR comment access. Draft publication needs contents and pull request write access. Subscribe to issue comments and PR events.
3. Provision a dedicated, disposable Linux worker host with Node 22 and Docker, separated from the API, production credentials and internal services. Run the controller with restricted access to its own daemon. For untrusted multi-tenant workloads use an isolated VM boundary and review host hardening before rollout. Containers share the host kernel.
4. Build from the backend root with `docker build -t prix-verifier:local worker`. The sample image warms a limited public npm cache. Populate /opt/cache with approved public dependencies and /opt/wheels with approved wheels at trusted image build time. Never bake credentials or private packages into a shared image. Keep networking disabled for repository jobs. Unsupported dependencies should produce incomplete evidence. Pin the reviewed image using PRIX_IMAGE.
5. Generate a dedicated high-entropy PRIX_WORKER_TOKEN of at least 32 characters and inject it into the API and controller secret stores. Set PRIX_API_ORIGIN on the controller to the HTTPS backend origin. The controller receives repository archives and can submit evidence. Restrict endpoint ingress to worker hosts. Never expose its token to the browser, job containers or logs. Do not give the controller GitHub, billing, model or database credentials.
6. Run `npm run worker` under a supervisor on the dedicated host. Each process works on one job at a time. Claims poll every five seconds. Heartbeats run every 15 seconds with 60-second leases, at most two attempts and a 15-minute deadline including queue time. The controller caps execution at ten minutes per attempt. Monitor queue timeouts, stale jobs, offline status and missing comment publications.
7. Validate with a disposable selected repository before enabling customer traffic. Exercise a passing PR, a failing PR, duplicate delivery, permission removal, changed head, worker interruption and owner cancellation. Stop controllers to block new work after the 45-second online window. Rotate the shared secret on both ends if compromised.

Jobs use non-root containers, read-only root filesystems, no host mounts, no network, dropped capabilities, one CPU, 1 GiB RAM and bounded temporary storage. Compressed archives are limited to 16 MiB. The API stores job metadata and structured results, excluding source archives and raw runner logs. Worker polling purges rows older than 30 days. Account deletion cascades. Published comments and draft PRs remain subject to GitHub retention.

## Reproducing the checks

Run `npm run test:verify` in the backend, then `npm test` and `npm run typecheck` in the frontend. Build the worker image before `npm run test:sandbox`. For the browser suite install the PGlite fixture with `npm run test:e2e:setup` and provide Python Playwright and Chrome. Set PRIX_E2E_DOCKER=1 and run `npm run test:e2e` from the backend with the frontend in the sibling prix-frontend-old directory. This exercises local webhook, database, API, BFF, browser and worker paths using simulated external providers. No live GitHub writes or payments are required.
