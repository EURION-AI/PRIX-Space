import type {Context} from 'probot'
import {createHash} from 'node:crypto'
import {db} from '../supabase'
import {canAccessSelectedRepo} from '../eligibility'
import {readConfig} from '../prix-config'
import {createInstallationOctokit} from '../mount'
import {validProposal} from '../proposal-validation'
import {
  Denied,
  enqueue,
  paid,
  settle,
  startDispatch,
  type Job
} from './queue'
import {
  detectProjectEcosystem,
  dispatchVerificationWorkflow,
  hasVerificationWorkflow,
  mintJobToken,
  renderActionsWorkflow,
  WORKFLOW_PATH
} from './actions'
import type {Policy, External} from './evidence'
import {renderReport} from './evidence'
import {draft} from './publisher'
import {z} from 'zod'
const testPath =
  /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/
const safe = (p: string) =>
  /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,179}$/.test(p) &&
  !p.includes('..') &&
  !p.includes('//')
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const repoArgs = (name: string) => ({
  owner: name.split('/')[0],
  repo: name.split('/')[1]
})
async function writer(api: any, repo: any, username: string, id: number) {
  const {data} = await api.repos.getCollaboratorPermissionLevel({
    ...repo,
    username
  })
  return (
    data.user?.id === Number(id) &&
    ['admin', 'maintain', 'write'].includes(data.permission)
  )
}
export async function authorize(job: Job) {
  const {octokit: api, token} = await createInstallationOctokit(
    Number(job.installation_id)
  )
  const repo = repoArgs(job.repo)
  const {data: pr} = await api.pulls.get({...repo, pull_number: job.pr})
  const r = pr.base.repo
  if (
    pr.state !== 'open' ||
    pr.head.sha !== job.candidate ||
    pr.base.sha !== job.baseline ||
    r.full_name !== job.repo ||
    r.id !== Number(job.repository_id) ||
    r.owner.id !== Number(job.github_id) ||
    !(await canAccessSelectedRepo(r, Number(job.installation_id))) ||
    !(await writer(api, repo, job.actor, job.actor_id))
  )
    throw new Denied('Access or revision changed')
  const account = (
    await db.query('SELECT plan FROM users WHERE github_id=$1', [job.github_id])
  ).rows[0]
  if (!account || account.plan !== job.plan || !paid(account.plan))
    throw new Denied('Plan changed')
  return {api, repo, pr, token}
}
async function proposal(
  api: any,
  repo: any,
  pr: number,
  head: string,
  id: number,
  runner: string
) {
  const {data: c} = await api.issues.getComment({...repo, comment_id: id})
  c.body = String(c.body ?? '').replace(/\r\n/g, '\n')
  const m =
    /Suggested new file `([^\x60]+)`\n\n\x60{3}(?:typescript|python)\n([\s\S]+)\n\x60{3}$/.exec(
      c.body
    )
  if (
    !m ||
    !c.issue_url.endsWith('/issues/' + pr) ||
    c.user?.type !== 'Bot' ||
    !process.env.APP_ID ||
    c.performed_via_github_app?.id !== Number(process.env.APP_ID) ||
    !c.body.startsWith('### PRIX test proposal · ' + runner + ' ·') ||
    !c.body.includes('at `' + head + '`') ||
    !safe(m[1]) ||
    !testPath.test(m[1]) ||
    !validProposal(m[2], runner)
  )
    throw new Denied(
      'Use a PRIX test proposal on this PR at the current revision.'
    )
  return {
    path: m[1],
    content: Buffer.from(m[2]).toString('base64'),
    hash: sha(c.body)
  }
}
export function riskFlags(files: any[], truncated: boolean) {
  const flags = new Set<string>()
  if (truncated) flags.add('Changed files truncated')
  for (const f of files) {
    if (
      /(^|\/)(\.github\/workflows\/|\.prix\.yml$|(?:jest|vitest|tsconfig|pytest)\.config\.|tsconfig\.json|pytest\.ini|pyproject\.toml|package\.json)/.test(
        f.filename
      )
    )
      flags.add('Validation configuration changed')
    if (
      testPath.test(f.filename) &&
      (f.status === 'removed' ||
        !f.patch ||
        f.deletions > 0 ||
        /^\+.*(?:\.skip\b|\.only\b|\.todo\b|xfail|pytest\.mark\.skip|assert True|skipTest)/m.test(
          f.patch
        ))
    )
      flags.add('Test removal or suppression needs review')
  }
  return [...flags]
}
async function plan(
  ctx: Context<'issue_comment'>,
  pr: any,
  full: boolean,
  proposalId?: number
) {
  const repo = ctx.repo(),
    api = ctx.octokit
  const {config} = await readConfig(api, repo, pr.base.sha)
  const v = config.verification
  if (!v.enabled)
    throw new Denied('Verification is disabled on the base branch.')
  const {data: tree} = await api.git.getTree({
    ...repo,
    tree_sha: pr.base.sha,
    recursive: '1'
  })
  if (tree.truncated)
    throw new Denied('Repository exceeds verification limits.')
  const paths = new Set(tree.tree.map(x => x.path))
  const pkg = tree.tree.find(x => x.path === 'package.json')
  let manifest: any = {}
  if (pkg?.sha && pkg.mode === '100644' && (pkg.size ?? Infinity) < 128000) {
    const {data} = await api.git.getBlob({...repo, file_sha: pkg.sha})
    manifest = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'))
  }
  const deps = {...manifest.dependencies, ...manifest.devDependencies}
  const runner =
    v.runner !== 'auto'
      ? v.runner
      : deps.vitest
        ? 'vitest'
        : deps.jest
          ? 'jest'
          : paths.has('pytest.ini') ||
              tree.tree.some(x => /test_.*\.py$|_test\.py$/.test(x.path ?? ''))
            ? 'pytest'
            : /node --test/.test(manifest.scripts?.test ?? '') ||
                tree.tree.some(x => /\.test\.[cm]?js$/.test(x.path ?? ''))
              ? 'node'
              : null
  if (!runner)
    throw new Denied(
      'Unsupported framework. Configure verification.runner in .prix.yml.'
    )
  const py = runner === 'pytest'
  const install = py
    ? paths.has('requirements.txt')
    : paths.has('package-lock.json')
  if (!py && !install && (Object.keys(deps).length || runner !== 'node'))
    throw new Denied(
      'Node dependencies require package-lock.json for offline verification.'
    )
  const {data: files} = await api.pulls.listFiles({
    ...repo,
    pull_number: pr.number,
    per_page: 100
  })
  const flags = riskFlags(files, files.length < pr.changed_files)
  const changes = files.filter(
    f =>
      testPath.test(f.filename) &&
      f.status !== 'removed' &&
      f.filename.endsWith('.py') === py
  )
  const tests = changes
    .filter(f => safe(f.filename))
    .slice(0, 6)
    .map(f => f.filename)
  if (tests.length !== changes.length) flags.push('Regression scope truncated')
  const policy: Policy = {
    runner,
    build: py || v.build || Boolean(manifest.scripts?.build),
    types: !py && paths.has('tsconfig.json'),
    install,
    required: v.required_checks,
    flags,
    focus: [],
    tests,
    maintenance: v.maintainability_check,
    docs: v.documentation_check
  }
  policy.coverage = v.coverage && full
  if (proposalId) {
    if (!config.features.test_generation)
      throw new Denied('Test proposals are disabled by the base settings.')
    const p = await proposal(
      api,
      repo,
      pr.number,
      pr.head.sha,
      proposalId,
      runner
    )
    if (paths.has(p.path) || files.some(x => x.filename === p.path))
      throw new Denied('Proposed path already exists.')
    tests.push(p.path)
    policy.proposal = proposalId
    policy.proposalHash = p.hash
  }
  if (!full) {
    const stems = files.map(f => f.filename.split('/').pop()!.split('.')[0])
    policy.focus = tree.tree
      .map(x => x.path ?? '')
      .filter(
        p =>
          safe(p) &&
          testPath.test(p) &&
          p.endsWith('.py') === py &&
          stems.some(
            s =>
              p
                .split('/')
                .pop()!
                .replace(/^test_/, '')
                .split('.')[0] === s
          )
      )
      .slice(0, 12)
  }
  const merge = (
    await db.query(
      `SELECT head_sha,base_sha FROM merge_resolutions WHERE github_id=$1 AND repo_full_name=$2 AND resolution_pr_number=$3 AND status='completed' ORDER BY created_at DESC LIMIT 1`,
      [
        ctx.payload.repository.owner.id,
        ctx.payload.repository.full_name,
        pr.number
      ]
    )
  ).rows[0]
  if (merge) policy.inputs = [merge.head_sha, merge.base_sha]
  return policy
}
export function isWorkflowPermissionError(err: unknown): boolean {
  const e = err as {status?: number; message?: string} | null
  if (!e || typeof e !== 'object') return false
  const status = Number(e.status)
  const msg = String(e.message || '')
  if (![403, 404, 422].includes(status)) return false
  return /workflow|resource not accessible by integration|refusing to allow a github app|permission/i.test(
    msg
  )
}

export function formatVerificationError(
  err: unknown,
  context?: {setup?: boolean}
): string {
  if (err instanceof Denied) return err.message
  const e = err as {status?: number; message?: string} | null
  const status = Number(e?.status)
  if (
    isWorkflowPermissionError(err) ||
    (context?.setup && (status === 403 || status === 422))
  ) {
    return `The PRIX GitHub App needs \`Workflows: Read and write\` permission to create \`${WORKFLOW_PATH}\`. Update the app permissions (and approve them on this repository), or add \`${WORKFLOW_PATH}\` manually on the default branch, then re-run \`!prix verify\`.`
  }
  return 'Could not start verification. Check your dashboard before retrying.'
}

export async function handleVerify(
  ctx: Context<'issue_comment'>,
  args: string[],
  readiness = false
) {
  const {issue, comment, repository: r, installation} = ctx.payload
  const api = ctx.octokit,
    repo = ctx.repo(),
    number = issue.number
  const reply = (body: string) =>
    api.issues.createComment({...repo, issue_number: number, body})
  let isSetup = false
  try {
    if (!issue.pull_request)
      throw new Denied('Use verification on an open pull request.')
    if (readiness) {
      if (args.length)
        throw new Denied('Use `!prix readiness` without arguments.')
      if (
        !comment.user ||
        !(await writer(api, repo, comment.user.login, comment.user.id))
      )
        throw new Denied('Write access required.')
      const job = (
        await db.query(
          `SELECT * FROM verification_jobs WHERE github_id=$1 AND repository_id=$2 AND pr=$3 AND installation_id=$4 AND created_at>now()-interval '1 day' ORDER BY created_at DESC LIMIT 1`,
          [r.owner.id, r.id, number, installation?.id]
        )
      ).rows[0] as Job | undefined
      if (!job?.result?.readiness)
        throw new Denied(
          'No recent report. Check dashboard progress or run `!prix verify --full`.'
        )
      const now = await authorize(job)
      const external = await externalChecks(api, repo, now.pr, job.policy)
      if (
        Object.keys({...external, ...job.result.external}).some(
          k => external[k as keyof External] !== job.result.external[k]
        )
      )
        throw new Denied(
          'GitHub checks changed. Run `!prix verify --full` for a new assessment.'
        )
      if (job.policy.proposal) await overlay(job, api, repo)
      await reply(renderReport(job, job.result))
      return
    }
    if (
      args.length === 2 &&
      args[0] === '--publish-test' &&
      z.uuid().safeParse(args[1]).success
    ) {
      const job = (
        await db.query(
          `SELECT * FROM verification_jobs WHERE id=$1 AND github_id=$2 AND repository_id=$3 AND pr=$4 AND installation_id=$5 AND state='completed' AND created_at>now()-interval '1 day'`,
          [args[1], r.owner.id, r.id, number, installation?.id]
        )
      ).rows[0] as Job | undefined
      if (!job?.policy.proposal || !job.result?.verified || !comment.user)
        throw new Denied(
          'Use a recent full verified run with a PRIX proposal on this PR.'
        )
      const check = async () => {
        const now = await authorize(job)
        if (!(await writer(api, repo, comment.user!.login, comment.user!.id)))
          throw new Denied('Write access required.')
        const checks = await externalChecks(api, repo, now.pr, job.policy)
        if (checks.ci !== 'pass' || checks.merge !== 'clean')
          throw new Denied('Recheck CI and mergeability before publication.')
        return now.pr
      }
      const pr = await check()
      const item = (await overlay(job, api, repo))[0]
      const {data: files} = await api.git.getTree({
        ...repo,
        tree_sha: job.candidate,
        recursive: '1'
      })
      if (files.truncated || files.tree.some(f => f.path === item.path))
        throw new Denied('Cannot safely create this test file.')
      const url = await draft(
        api,
        repo,
        pr,
        item.path,
        Buffer.from(item.content, 'base64').toString('utf8'),
        'tests',
        'Regression proposal checked against ' +
          job.baseline +
          ' and ' +
          job.candidate +
          '. Review before merging. Run `!prix verify --full` to check this helper commit.',
        async () => {
          await check()
          await overlay(job, api, repo)
        }
      )
      await reply('Test draft ready for review · ' + url)
      return
    }
    if (args.length === 1 && args[0] === '--setup') {
      isSetup = true
      const id = Number(installation?.id)
      if (
        !comment.user ||
        !(await canAccessSelectedRepo(r, id)) ||
        !(await writer(api, repo, comment.user.login, comment.user.id))
      )
        throw new Denied(
          'Write access to a selected personal repository is required.'
        )
      const {data: pr} = await api.pulls.get({...repo, pull_number: number})
      if (pr.state !== 'open' || pr.base.repo.id !== r.id)
        throw new Denied('PR unavailable.')
      const defaultBranch = pr.base.repo.default_branch || 'main'
      const already = await hasVerificationWorkflow(api, repo, defaultBranch)
      if (already) {
        await reply(
          `\`${WORKFLOW_PATH}\` is already installed on \`${defaultBranch}\`. Run \`!prix verify\` or \`!prix verify --full\`.`
        )
        return
      }
      const {data: baseRef} = await api.git.getRef({
        ...repo,
        ref: 'heads/' + defaultBranch
      })
      let ecosystem: ReturnType<typeof detectProjectEcosystem> = 'polyglot'
      try {
        const {data: tree} = await api.git.getTree({
          ...repo,
          tree_sha: baseRef.object.sha,
          recursive: '1'
        })
        const fileSet = new Set(
          (tree.tree || []).map((t: any) => String(t.path || '')).filter(Boolean)
        )
        ecosystem = detectProjectEcosystem(fileSet)
      } catch {
        ecosystem = 'polyglot'
      }
      const targetPr = {
        ...pr,
        head: {ref: defaultBranch, sha: baseRef.object.sha, repo: pr.base.repo}
      }
      const url = await draft(
        api,
        repo,
        targetPr,
        WORKFLOW_PATH,
        renderActionsWorkflow(ecosystem),
        'verify-setup',
        `Adds the PRIX GitHub Actions verification workflow (${ecosystem}) so \`!prix verify\` runs on your own repository runner with zero external worker hosting.`,
        async () => {
          if (
            !(await canAccessSelectedRepo(r, id)) ||
            !(await writer(api, repo, comment.user!.login, comment.user!.id))
          )
            throw new Denied('Access changed before creating setup PR.')
        }
      )
      await reply(
        `PRIX verification workflow PR ready · ${url}\n\nMerge it into \`${defaultBranch}\`, then run \`!prix verify\` or \`!prix verify --full\`.`
      )
      return
    }
    const full = args[0] === '--full',
      rest = full ? args.slice(1) : args
    if (
      rest.length &&
      !(
        rest.length === 2 &&
        rest[0] === '--test' &&
        /^[1-9]\d{0,14}$/.test(rest[1])
      )
    )
      throw new Denied(
        'Use `!prix verify [--full] [--test COMMENT_ID]` or `!prix verify --setup`.'
      )
    const id = Number(installation?.id)
    if (
      !comment.user ||
      !(await canAccessSelectedRepo(r, id)) ||
      !(await writer(api, repo, comment.user.login, comment.user.id))
    )
      throw new Denied(
        'Write access to a selected personal repository is required.'
      )
    if (
      !paid(
        (
          await db.query('SELECT plan FROM users WHERE github_id=$1', [
            r.owner.id
          ])
        ).rows[0]?.plan
      )
    )
      throw new Denied('Verification requires Pro, Pro+ or Team.')
    if (
      (
        await db.query('SELECT id FROM verification_jobs WHERE request_id=$1', [
          comment.id
        ])
      ).rows.length
    )
      return
    const current = async () =>
      (await api.pulls.get({...repo, pull_number: number})).data
    const pr = await current()
    if (pr.state !== 'open' || pr.base.repo.id !== r.id)
      throw new Denied('PR unavailable.')
    const defaultBranch = pr.base.repo.default_branch || 'main'
    if (!(await hasVerificationWorkflow(api, repo, defaultBranch)))
      throw new Denied(
        `Missing \`${WORKFLOW_PATH}\` on \`${defaultBranch}\`. Run \`!prix verify --setup\` to open a setup PR (no operation used).`
      )
    const policy = await plan(ctx, pr, full, Number(rest[1]) || undefined)
    const latest = await current()
    if (
      latest.state !== 'open' ||
      latest.base.sha !== pr.base.sha ||
      latest.head.sha !== pr.head.sha
    )
      throw new Denied('PR changed. Request verification again.')
    const job = await enqueue(
      {
        github_id: r.owner.id,
        repository_id: r.id,
        installation_id: id,
        repo: r.full_name,
        actor: comment.user.login,
        actor_id: comment.user.id,
        pr: number,
        request_id: comment.id,
        baseline: pr.base.sha,
        candidate: pr.head.sha,
        scope: full ? 'full' : 'focused',
        policy
      },
      r.private
    )
    if (!job) return
    const posted = await reply(
      'PRIX verification queued on GitHub Actions · ' +
        job.scope +
        ' · `' +
        job.candidate.slice(0, 10) +
        '`. One operation used. [Progress and cancellation](https://www.prixai.xyz/dashboard)'
    )
    await db.query('UPDATE verification_jobs SET report_id=$2 WHERE id=$1', [
      job.id,
      posted.data.id
    ])
    const active = await startDispatch(job.id)
    if (!active) return
    try {
      const token = mintJobToken({
        jobId: active.id,
        lease: active.lease,
        repositoryId: active.repository_id,
        deadline: active.deadline
      })
      await dispatchVerificationWorkflow(api, repo, defaultBranch, {
        jobId: active.id,
        token
      })
    } catch {
      await settle(active, 'partial', 'dispatch-failed')
      await api.issues
        .updateComment({
          ...repo,
          comment_id: posted.data.id,
          body: `PRIX could not trigger \`${WORKFLOW_PATH}\` on \`${defaultBranch}\`. Ensure the GitHub App has \`actions: write\` permission and the workflow is enabled.`
        })
        .catch(() => {})
    }
  } catch (e) {
    if (!(e instanceof Denied)) {
      const err = e as {status?: number; message?: string} | null
      console.error('[VERIFY] handleVerify failed:', {
        repo: r?.full_name,
        pr: number,
        setup: isSetup,
        status: err?.status,
        message: String(err?.message || e).slice(0, 300)
      })
    }
    await reply(formatVerificationError(e, {setup: isSetup}))
  }
}
export async function externalChecks(
  api: any,
  repo: any,
  pr: any,
  policy: Policy
): Promise<External> {
  const merge =
    pr.mergeable == null ? 'unknown' : pr.mergeable ? 'clean' : 'conflict'
  try {
    const args = {...repo, ref: pr.head.sha, per_page: 100}
    const [{data: checks}, {data: status}] = await Promise.all([
      api.checks.listForRef(args),
      api.repos.getCombinedStatusForRef(args)
    ])
    const all = [
      ...checks.check_runs.map((c: any) => [c.name, c.conclusion]),
      ...status.statuses.map((s: any) => [s.context, s.state])
    ]
    if (
      all.some(([, s]) =>
        [
          'failure',
          'error',
          'cancelled',
          'timed_out',
          'action_required'
        ].includes(s)
      )
    )
      return {ci: 'failed', merge}
    const successful = (name: string) => {
      const matching = all.filter(([n]) => n === name)
      return matching.length > 0 && matching.every(([, s]) => s === 'success')
    }
    const complete =
      checks.total_count === checks.check_runs.length &&
      status.total_count === status.statuses.length &&
      all.some(([, s]) => s === 'success') &&
      all.every(([, s]) => ['success', 'skipped', 'neutral'].includes(s)) &&
      policy.required.every(successful)
    const category = (name?: string) => (name && successful(name) ? true : null)
    return {
      ci: complete ? 'pass' : 'unknown',
      merge,
      maintenance: category(policy.maintenance),
      docs: category(policy.docs)
    }
  } catch {
    return {ci: 'unknown', merge}
  }
}
export async function overlay(job: Job, api: any, repo: any) {
  const tests = job.policy.tests
  const items = []
  if (job.policy.proposal) {
    const p = await proposal(
      api,
      repo,
      job.pr,
      job.candidate,
      job.policy.proposal,
      job.policy.runner
    )
    if (p.hash !== job.policy.proposalHash) throw new Denied('Proposal changed')
    items.push({path: p.path, content: p.content})
  }
  if (tests.length > items.length) {
    const {data} = await api.git.getTree({
      ...repo,
      tree_sha: job.candidate,
      recursive: '1'
    })
    for (const path of tests) {
      if (items.some(x => x.path === path)) continue
      const entry = data.tree.find((e: any) => e.path === path)
      if (
        !entry ||
        !['100644', '100755'].includes(entry.mode) ||
        entry.size > 64000
      )
        throw new Denied('Invalid test file')
      const blob = await api.git.getBlob({...repo, file_sha: entry.sha})
      items.push({path, content: blob.data.content})
    }
  }
  return items
}
