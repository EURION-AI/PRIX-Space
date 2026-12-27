import {z} from 'zod'

export const checks = [
  'install',
  'build',
  'types',
  'suite',
  'regression'
] as const
export const phases = [
  'preparing',
  'baseline',
  'candidate',
  'retry-baseline',
  'retry-candidate',
  'reporting'
] as const
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const observation = z.strictObject({
  status: z.enum(['pass', 'fail', 'timeout', 'unavailable']),
  signature: digest.optional(),
  count: z.number().int().min(0).max(10000000).optional(),
  coverage: z.number().min(0).max(100).optional()
})
const run = z.strictObject({
  lock: digest.nullable(),
  checks: z.partialRecord(z.enum(checks), observation)
})
export const evidence = z.strictObject({
  image: digest,
  runtime: z.string().regex(/^(node|python) \d+\.\d+\.\d+$/),
  baseline: run,
  candidate: run,
  retryBaseline: run.optional(),
  retryCandidate: run.optional()
})
export type Evidence = z.infer<typeof evidence>
export type Policy = {
  runner: 'jest' | 'vitest' | 'node' | 'pytest'
  build: boolean
  types: boolean
  install: boolean
  required: string[]
  flags: string[]
  focus: string[]
  tests: string[]
  inputs?: string[]
  proposal?: number
  proposalHash?: string
  maintenance?: string
  docs?: string
  coverage?: boolean
}
type Observation = z.infer<typeof observation>
export function classify(
  a?: Observation,
  b?: Observation,
  againA?: Observation,
  againB?: Observation
) {
  if (!a || !b || [a, b].some(x => !['pass', 'fail'].includes(x.status)))
    return 'inconclusive'
  for (const [first, retry] of [
    [a, againA],
    [b, againB]
  ] as const) {
    if (first.status === 'fail' && !retry) return 'inconclusive'
    if (retry) {
      if (!['pass', 'fail'].includes(retry.status)) return 'inconclusive'
      if (first.status !== retry.status) return 'flaky'
      if (
        first.status === 'fail' &&
        (!first.signature || first.signature !== retry.signature)
      )
        return 'inconclusive'
    }
  }
  if (a.status === 'pass') return b.status === 'pass' ? 'passed' : 'introduced'
  if (b.status === 'pass') return 'resolved'
  return a.signature === b.signature ? 'pre-existing' : 'inconclusive'
}
export type External = {
  ci: 'pass' | 'failed' | 'unknown'
  merge: 'clean' | 'conflict' | 'unknown'
  maintenance?: boolean | null
  docs?: boolean | null
}
export function commands(p: Policy) {
  const py = p.runner === 'pytest'
  const run = {
    jest: 'node node_modules/jest/bin/jest.js --runInBand --ci',
    vitest: 'node node_modules/vitest/vitest.mjs run --maxWorkers=1',
    node: 'node --test',
    pytest: 'python3 -m pytest -q'
  }[p.runner]
  const test = (paths: string[]) =>
    [
      run,
      ...(p.runner === 'jest' && paths.length ? ['--runTestsByPath'] : []),
      ...paths
    ].join(' ')
  return [
    ...(p.install
      ? [
          py
            ? 'python3 -m pip install --no-index --only-binary=:all: --find-links=/opt/wheels --target=/work/.prix-deps -r requirements.txt'
            : 'npm ci --offline --ignore-scripts --no-audit --no-fund --cache=/tmp/cache'
        ]
      : []),
    ...(p.build
      ? [py ? 'python3 -m compileall -q .' : 'npm run build --offline']
      : []),
    ...(p.types ? ['node node_modules/typescript/bin/tsc --noEmit'] : []),
    test(p.focus) +
      (p.coverage
        ? {
            node: ' --experimental-test-coverage',
            jest: ' --coverage --coverageReporters=text-summary',
            vitest: ' --coverage --coverage.reporter=text-summary',
            pytest: ' --cov=. --cov-report=term'
          }[p.runner]
        : ''),
    ...(p.tests.length ? [test(p.tests)] : [])
  ]
}
export function assess(
  policy: Policy,
  scope: string,
  e: Evidence,
  external: External
) {
  const flags = [...policy.flags]
  if (external.ci !== 'pass')
    flags.push(
      external.ci === 'failed' ? 'CI failed' : 'Required checks unconfirmed'
    )
  if (external.merge !== 'clean')
    flags.push(
      external.merge === 'conflict' ? 'Merge conflict' : 'Mergeability unknown'
    )
  const steps = checks.filter(
    k =>
      k === 'suite' ||
      (k === 'types' && policy.types) ||
      (k === 'install' && policy.install) ||
      (k === 'build' && policy.build) ||
      (k === 'regression' && policy.tests.length > 0)
  )
  const rows = steps.map(k => {
    const a = e.baseline.checks[k],
      b = e.candidate.checks[k]
    let outcome = classify(
      a,
      b,
      e.retryBaseline?.checks[k],
      e.retryCandidate?.checks[k]
    )
    if (
      (k === 'suite' || k === 'regression') &&
      (!b?.count || !a?.count || a.count > b.count)
    )
      outcome = 'inconclusive'
    if (
      k === 'install' &&
      (!e.baseline.lock || !e.candidate.lock || outcome !== 'passed')
    )
      outcome = 'inconclusive'
    return {
      name: k,
      baseline: a?.status ?? 'missing',
      candidate: b?.status ?? 'missing',
      before: a?.count,
      after: b?.count,
      outcome
    }
  })
  const passes = (name: string) =>
    rows.some(
      r => r.name === name && ['passed', 'resolved'].includes(r.outcome)
    )
  const failed =
    rows.some(r => ['introduced', 'pre-existing'].includes(r.outcome)) ||
    external.ci === 'failed' ||
    external.merge === 'conflict'
  const incomplete =
    rows.some(r => ['inconclusive', 'flaky'].includes(r.outcome)) ||
    flags.length > 0
  const verified = !failed && !incomplete && scope === 'full'
  const factors = [
    [
      'Correctness',
      30,
      passes('suite') && (!policy.tests.length || passes('regression'))
    ],
    [
      'CI and tests',
      25,
      external.ci === 'pass' && passes('suite') && scope === 'full'
    ],
    [
      'Compatibility',
      20,
      external.merge === 'clean' &&
        (!policy.types || passes('types')) &&
        (!policy.install || passes('install')) &&
        (!policy.build || passes('build'))
    ],
    ['Maintainability', 15, external.maintenance ?? null],
    ['Documentation', 10, external.docs ?? null]
  ] as const
  const points = factors.reduce((n, [, weight, ok]) => n + (ok ? weight : 0), 0)
  const a = e.baseline.checks.suite,
    b = e.candidate.checks.suite
  const coverage =
    policy.coverage &&
    a?.status === 'pass' &&
    b?.status === 'pass' &&
    a.count === b.count &&
    a.count &&
    a.coverage != null &&
    b.coverage != null &&
    e.baseline.lock === e.candidate.lock
      ? {before: a.coverage, after: b.coverage}
      : null
  return {
    state: failed ? 'failed' : incomplete ? 'partial' : 'completed',
    verified,
    rows,
    flags,
    external,
    coverage,
    readiness: {
      points,
      possible: 100,
      incomplete:
        incomplete || scope !== 'full' || factors.some(f => f[2] === null),
      factors
    },
    commands: commands(policy),
    runtime: e.runtime,
    image: e.image,
    locks: [e.baseline.lock, e.candidate.lock],
    recordedAt: new Date().toISOString()
  }
}
export function renderReport(job: any, result: ReturnType<typeof assess>) {
  const title = result.verified
    ? 'Full suite verified'
    : result.state === 'completed'
      ? 'Focused checks passed'
      : result.state === 'failed'
        ? 'Blocked'
        : 'Incomplete'
  const root = 'https://github.com/' + job.repo + '/commit/'
  const link = (sha: string) => '[' + sha.slice(0, 10) + '](' + root + sha + ')'
  return [
    '### PRIX verification · ' + title,
    link(job.baseline) +
      ' → ' +
      link(job.candidate) +
      ' · ' +
      job.scope +
      ' · ' +
      result.runtime +
      ' · ' +
      result.recordedAt,
    job.policy.inputs?.length
      ? 'Merge inputs ' + job.policy.inputs.map(link).join(' + ')
      : '',
    '| Check | Baseline | Candidate | Outcome |\n|---|---|---|---|\n' +
      result.rows
        .map(
          r =>
            '| ' +
            r.name +
            ' | ' +
            r.baseline +
            (r.before != null ? ' (' + r.before + ')' : '') +
            ' | ' +
            r.candidate +
            (r.after != null ? ' (' + r.after + ')' : '') +
            ' | ' +
            r.outcome +
            ' |'
        )
        .join('\n'),
    ...result.flags.map(f => '**Attention** · ' + f),
    result.coverage
      ? 'Suite line coverage · ' +
        result.coverage.before +
        '% → ' +
        result.coverage.after +
        '%'
      : 'Comparable coverage unavailable.',
    result.verified && job.policy.proposal
      ? 'Review the tested proposal, then use `!prix verify --publish-test ' +
        job.id +
        '` for a separate draft PR.'
      : '',
    'Readiness evidence · ' +
      result.readiness.points +
      '/100' +
      (result.readiness.incomplete ? ' · incomplete' : ''),
    'Planned commands in each sandbox\n\n' +
      result.commands.map(c => '    ' + c).join('\n'),
    result.readiness.factors
      .map(
        ([name, w, ok]) =>
          name + ' ' + (ok === null ? 'unassessed' : (ok ? w : 0) + '/' + w)
      )
      .join(' · '),
    'Image SHA256 `' +
      result.image +
      '` · lockfile SHA256 ' +
      result.locks.map(x => (x ? '`' + x + '`' : 'none')).join(' → '),
    'Results cover only these commits and checks. Branch protections still apply.'
  ]
    .filter(Boolean)
    .join('\n\n')
}
