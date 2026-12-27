# PRIX developer essentials

## Pull request commands

Use `!prix`, `/prix` or `prix` at the start of a new comment. These features require an eligible selected repository on a connected personal installation. Free accounts can activate five public repositories. Starter includes public repositories. Private repositories require Pro or higher. These commands require write, maintain or admin permission on the base repository.

| Command | Result | Allowance |
| --- | --- | --- |
| `!prix ci` or `!prix ci --explain` | [Actions diagnosis](ci-diagnosis.md) for the current head | None |
| `!prix config` | Effective settings for the exact base revision | None |
| `!prix test` | New test file proposal covering success, failure and boundary behavior | One fix |
| `!prix test --unit` | Focus on a function or component | One fix |
| `!prix test --integration` | Focus on boundaries with isolated fixtures | One fix |
| `!prix test --edge-cases` | Focus on error paths and invalid or missing values | One fix |
| `!prix test --coverage` | Suggest tests for potentially missed paths. No coverage measurements | One fix |
| `!prix triage` | Reply in a PRIX inline thread to record a decision | None |

### Test proposals

Choose one optional flag. The beta inspects the first 100 changed files and tries up to four eligible JS, TS, JSX, TSX or Python sources. It proposes one new file for the first supported source. It checks the head tree against the changed blob, reads root tooling metadata, looks for a sample test, and skips removed files, symlinks, generated paths, likely credentials, ignored files, output collisions and ambiguous frameworks. Source files are limited to 32,000 bytes. Truncated trees and repositories with only nested package manifests may not produce a proposal.

The model receives the selected source, a bounded patch, test example and project conventions. Keep secrets out of version control. Pattern filtering cannot detect every secret. The response is checked for obvious unsafe constructs and assertion quality. JS and TS use a syntax tree. Python checks are heuristic. Review all generated code, imports, mock behavior and assertions before using it. No customer code or package scripts run on the PRIX server.

The GitHub comment ID and allowance increment are recorded in a single database transaction. Duplicate deliveries cannot charge twice while the audit record is retained. Preflight rejections use no quota. An admitted request consumes one allowance even if generation fails static checks, publication fails or the branch changes. Retries within a single generation share this admission. A new user comment starts a separate request. Free has three shared monthly fix, merge and test requests. Starter shares 400 monthly reviews and fixes. Higher plans use their existing operations allowance and AI spend controls.

Proposals start in the pull request conversation. See [Phase 2](phase-2.md) for measured coverage, regression runs, verified test PRs and CI repairs.

## Repository settings

Select **Configure PRIX** beside an enabled repository in the dashboard. The editor reads the default branch, shows the effective settings, validates edits and opens a draft PR on a dedicated branch. Review and merge that PR to activate the settings. Reload if the default branch changed. The BFF forwards POST requests to `/api/github/config` for read, validate and propose. A valid session, personal installation, owner, repository ID and selected repository are checked on every request.

Incoming PRs use the root `.prix.yml` of their base commit. Editing the PR head cannot enable a feature for that PR. An absent file uses defaults. Invalid or unreadable settings stop affected commands. Use a regular UTF-8 file up to 16 KiB. Duplicate or unknown keys, unsupported tags and YAML aliases are rejected.

```yaml
language: en-US
review:
  enabled: true
  severity: info
  auto_review: true
  review_drafts: false
features:
  test_generation: true
  ci_analysis: true
  merge_resolution: true
ignore: []
rules: []
suppressions: []
automation:
  auto_fix: false
  auto_merge: false
```

- `enabled` gates automated and forced reviews. `auto_review` gates automatic events. Draft reviews require explicit opt-in. Ready-for-review events trigger review eligibility again.
- The severity floor accepts info, low (minor), medium or high (major), and critical. The review engine has four levels. Its normal signal filters still apply.
- Ignore paths use repository-relative globs such as `dist/**` and `**/*.generated.ts` for review and test scope. They do not exclude a conflict from Git's merge. Disable merge resolution to block the whole command.
- Rules are up to 12 short conventions used for review and test prompts. Permissions, quotas and server safety checks remain independent. Both automation flags must stay false.

## Review follow-ups

PRIX tracks inline findings through a fingerprint of the issue type, title, symbol and normalized source context. It checks the path or GitHub rename mapping and links repeated findings to the original discussion. A changed title, symbol, code or missing rename mapping can yield a new finding. Summary-only findings do not have reply threads. Absence from an incremental diff never proves a fix.

Reply directly to a marked PRIX finding with one of the following commands. Each decision needs a reason. Optional expiry dates use midnight UTC.

```text
!prix triage partial Guard added at the first call site
!prix triage fixed Covered by the new null regression test
!prix triage false-positive The schema guarantees this field
!prix triage intentional Compatibility with the legacy client
!prix triage debt until=2030-06-01 Scheduled in the next migration
!prix triage reopen Regression reproduced on the current head
```

The bot links the original reason and retains the discussion. The latest bot-recorded decision governs the next matching review. A matching fixed, reopened or expired finding is published again. Other repeats link to the existing thread. The command records PRIX state and leaves GitHub's native resolution control unchanged.

For repository-wide suppression across PRs use the displayed finding ID, exact path and a reason. Remove the entry to undo it. Git preserves the history.

```yaml
suppressions:
  - id: "1234567890abcdef12345678"
    path: src/adapter.ts
    reason: Legacy response shape required through migration
    until: "2030-06-01"
```

## Deployment and verification

1. Apply [the audit migration](../supabase/migrations/20261227061404_test_generation_admission.sql) before enabling the backend. It adds the test operation and a unique GitHub comment ID. No prompts or source are stored in this column.
2. Install dependencies with the committed lockfile. Configure the actual GitHub App slug in `GITHUB_APP_NAME`, its ID, credentials, webhook secret, model provider and database. Subscribe to issue comments, pull requests and pull request review comments. The app needs Actions read for diagnosis and Contents and Pull Requests write for draft settings PRs.
3. Run `npm run test:verify` in the backend and `npm test` and `npm run typecheck` in the frontend. Use `npm run test:e2e:setup` once to install PGlite, then `npm run test:e2e` with Python Playwright and local Chrome.
4. The local suite uses simulated GitHub, AI and billing providers. Before rollout, check a disposable selected repository with the actual app permissions, a draft PR, a fork, a failing job and a settings update. Confirm the live provider generates applicable tests. Do not treat local fixtures as evidence of live provider behavior.
