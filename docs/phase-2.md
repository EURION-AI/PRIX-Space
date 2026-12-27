# Phase 2 – verification and reliability

## Using verification

On an open pull request in a selected personal repository, a writer, maintainer or admin can run the following commands. The installation owner must have Pro, Pro+ or Team and available usage. Organization workspaces are outside this release.

| Comment | Result |
| --- | --- |
| `!prix verify --setup` | Open a draft PR adding `.github/workflows/prix-verify.yml` to the default branch so verification runs on the repository's own GitHub Actions runner (no external worker host required). |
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

## Execution model (GitHub Actions runner)

The standalone Docker worker host has been replaced by a GitHub Actions runner executed on the repository owner's own GitHub Actions quota:

1. Run `!prix verify --setup` once per repository and merge the generated `.github/workflows/prix-verify.yml` into the default branch.
2. When `!prix verify` or `!prix verify --full` runs, PRIX enqueues the job in `verification_jobs`, mints a short-lived HMAC-SHA256 callback token scoped strictly to `(jobId, lease, repositoryId)`, and dispatches `workflow_dispatch` with `job_id`, `token`, and `callback_url`.
3. The workflow checks out `baseline` and `candidate` in isolated temporary git worktrees, fetches job configuration and test overlays from `POST /api/verification/callback`, runs checks (`install`, `build`, `types`, `suite`, `regression`), retries failures once, and posts structured evidence back to `POST /api/verification/callback`.
4. No global worker secret (`PRIX_WORKER_TOKEN`) exists or is ever placed in customer repositories. Ensure the GitHub App has `actions: write` permission to trigger `workflow_dispatch`.
5. Keep `POST /api/verification/callback` off the frontend BFF allowlist. Optional overrides: `PRIX_VERIFY_CALLBACK_SECRET` (defaults to `SESSION_SECRET` / `PRIX_API_SECRET`) and `PRIX_VERIFY_CALLBACK_URL`.

## Reproducing the checks

Run `npm run test:verify` in the backend, then `npm test` and `npm run typecheck` in the frontend.
