# GitHub Actions diagnosis (manual beta)

Comment `!prix ci` on an open pull request to group failed jobs and see next
steps. Use `!prix ci --explain` for additional context. Reissue the command
after a rerun to refresh the report. These diagnosis commands do not trigger workflows, execute
repository code, create patches, send logs to a model or consume AI quota.

See [Phase 2](phase-2.md) for the separate paid `!prix ci --fix` proposal and explicit draft approval commands.

The GitHub App needs [Actions read permission](https://docs.github.com/en/rest/actions/workflow-runs)
in addition to existing PR comment access. The commenter needs write access
or higher on the base repository. Personal installation, repository selection
and private repository tier rules apply.

The report covers exact head SHA runs in the base repository. It can miss
merge-commit checks, fork-only runs and external providers. A matching failed
workflow on the base SHA does not establish a shared cause. The first 100
runs, five failing workflows, 100 jobs per run and eight failed jobs are the
inspection limits. Only the first MiB per job is parsed. Paths are restricted
to recognizable entries in the first 100 changed files. Raw logs stay out of
comments. Reports show links, diagnostic categories and supported compiler
codes. Treat diagnoses as hints and check the linked job before acting.
