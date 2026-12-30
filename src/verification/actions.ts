/**
 * GitHub Actions Verification Runner
 *
 * Runs `!prix verify` inside the repository owner's own GitHub Actions
 * runner (`ubuntu-latest`) instead of a PRIX-hosted Docker worker.
 *
 * Security model:
 * - Zero global worker tokens ever leave PRIX.
 * - Each dispatched job gets a short-lived HMAC-SHA256 token scoped strictly
 *   to one (jobId, lease, repositoryId) tuple and bounded by job deadline.
 * - The workflow only needs `contents: read` and never receives PRIX secrets.
 */

import {createHmac} from 'node:crypto'
import {timingSafeCompare} from '../auth/session'

export const WORKFLOW_FILE = 'prix-verify.yml'
export const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`
export const MAX_TOKEN_TTL_MS = 20 * 60 * 1000

export interface JobCallbackClaims {
  jobId: string
  lease: string
  repositoryId: number
  exp: number
}

function getCallbackSecret(): string {
  return (
    process.env.PRIX_VERIFY_CALLBACK_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.PRIX_API_SECRET ||
    ''
  )
}

export function isActionsCallbackConfigured(): boolean {
  const secret = getCallbackSecret()
  return secret.length >= 16
}

export function getCallbackUrl(): string {
  if (process.env.PRIX_VERIFY_CALLBACK_URL) {
    return process.env.PRIX_VERIFY_CALLBACK_URL
  }
  const base = (process.env.APP_URL || 'https://www.prixai.xyz').replace(
    /\/+$/,
    ''
  )
  return `${base}/api/verification/callback`
}

function sign(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

export function mintJobToken(input: {
  jobId: string
  lease: string
  repositoryId: number
  deadline: string | Date
}): string {
  const secret = getCallbackSecret()
  if (secret.length < 16) {
    throw new Error('Verification callback secret is not configured.')
  }
  const deadlineMs =
    input.deadline instanceof Date
      ? input.deadline.getTime()
      : Date.parse(input.deadline)
  const now = Date.now()
  const maxExp = now + MAX_TOKEN_TTL_MS
  const exp = Number.isFinite(deadlineMs)
    ? Math.max(now + 60_000, Math.min(deadlineMs, maxExp))
    : maxExp
  const payload: JobCallbackClaims = {
    jobId: input.jobId,
    lease: input.lease,
    repositoryId: Number(input.repositoryId),
    exp
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url'
  )
  return `${encoded}.${sign(encoded, secret)}`
}

export function verifyJobToken(token: string | undefined): JobCallbackClaims | null {
  if (!token || typeof token !== 'string') return null
  const secret = getCallbackSecret()
  if (secret.length < 16) return null
  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  const expected = sign(parts[0], secret)
  if (!timingSafeCompare(parts[1], expected)) return null
  try {
    const parsed = JSON.parse(
      Buffer.from(parts[0], 'base64url').toString('utf8')
    ) as Partial<JobCallbackClaims>
    if (
      typeof parsed.jobId !== 'string' ||
      typeof parsed.lease !== 'string' ||
      typeof parsed.repositoryId !== 'number' ||
      !Number.isInteger(parsed.repositoryId) ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= Date.now()
    ) {
      return null
    }
    return parsed as JobCallbackClaims
  } catch {
    return null
  }
}

export async function hasVerificationWorkflow(
  api: any,
  repo: {owner: string; repo: string},
  ref: string
): Promise<boolean> {
  try {
    const res = await api.repos.getContent({
      ...repo,
      path: WORKFLOW_PATH,
      ref
    })
    return Boolean(res?.data && !Array.isArray(res.data))
  } catch (err: any) {
    if (err?.status === 404) return false
    throw err
  }
}

export async function dispatchVerificationWorkflow(
  api: any,
  repo: {owner: string; repo: string},
  ref: string,
  inputs: {jobId: string; token: string; callbackUrl?: string}
): Promise<void> {
  await api.actions.createWorkflowDispatch({
    ...repo,
    workflow_id: WORKFLOW_FILE,
    ref,
    inputs: {
      job_id: inputs.jobId,
      token: inputs.token,
      callback_url: inputs.callbackUrl || getCallbackUrl()
    }
  })
}

export type ProjectEcosystem =
  | 'node'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'dotnet'
  | 'ruby'
  | 'php'
  | 'polyglot'

export function detectProjectEcosystem(files: Set<string>): ProjectEcosystem {
  const has = (re: RegExp) => [...files].some(f => re.test(f))
  const found: ProjectEcosystem[] = []
  if (has(/(^|\/)package\.json$/)) found.push('node')
  if (has(/(^|\/)(?:pyproject\.toml|requirements\.txt|setup\.py)$/)) found.push('python')
  if (has(/(^|\/)go\.mod$/)) found.push('go')
  if (has(/(^|\/)Cargo\.toml$/)) found.push('rust')
  if (has(/(^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?)$/)) found.push('java')
  if (has(/\.csproj$/i)) found.push('dotnet')
  if (has(/(^|\/)Gemfile$/)) found.push('ruby')
  if (has(/(^|\/)composer\.json$/)) found.push('php')
  if (found.length === 1) return found[0]
  if (found.includes('node') && found.includes('python') && found.length === 2) return 'polyglot'
  return found[0] ?? 'polyglot'
}

export function renderActionsWorkflow(ecosystem?: ProjectEcosystem): string {
  if (ecosystem && ecosystem !== 'node' && ecosystem !== 'python' && ecosystem !== 'polyglot') {
    const setupMap: Record<'go' | 'rust' | 'java' | 'dotnet' | 'ruby' | 'php', {step: string; test: string}> = {
      go: {
        step: `      - name: Setup Go\n        uses: actions/setup-go@v5\n        with:\n          go-version: '1.22'`,
        test: 'go test ./...'
      },
      rust: {
        step: `      - name: Setup Rust\n        uses: dtolnay/rust-toolchain@stable`,
        test: 'cargo test'
      },
      java: {
        step: `      - name: Setup Java\n        uses: actions/setup-java@v4\n        with:\n          distribution: 'temurin'\n          java-version: '21'`,
        test: 'if [ -f gradlew ]; then ./gradlew test; else mvn -B test; fi'
      },
      dotnet: {
        step: `      - name: Setup .NET\n        uses: actions/setup-dotnet@v4\n        with:\n          dotnet-version: '8.0.x'`,
        test: 'dotnet test'
      },
      ruby: {
        step: `      - name: Setup Ruby\n        uses: ruby/setup-ruby@v1\n        with:\n          ruby-version: '3.3'\n          bundler-cache: true`,
        test: 'bundle exec rspec 2>/dev/null || bundle exec rake test'
      },
      php: {
        step: `      - name: Setup PHP\n        uses: shivammathur/setup-php@v2\n        with:\n          php-version: '8.3'`,
        test: 'composer install --no-interaction --prefer-dist && vendor/bin/phpunit'
      }
    }
    const cfg = setupMap[ecosystem]
    return `name: PRIX Verify

on:
  workflow_dispatch:
    inputs:
      job_id:
        description: PRIX verification job ID
        required: true
        type: string
      token:
        description: Short-lived single-job callback token
        required: true
        type: string
      callback_url:
        description: PRIX callback endpoint URL
        required: false
        type: string
        default: https://www.prixai.xyz/api/verification/callback

permissions:
  contents: read

concurrency:
  group: prix-verify-\${{ inputs.job_id }}
  cancel-in-progress: false

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false

${cfg.step}

      - name: Run ${ecosystem} test suite
        run: ${cfg.test}
`
  }
  return `name: PRIX Verify

on:
  workflow_dispatch:
    inputs:
      job_id:
        description: PRIX verification job ID
        required: true
        type: string
      token:
        description: Short-lived single-job callback token
        required: true
        type: string
      callback_url:
        description: PRIX callback endpoint URL
        required: false
        type: string
        default: https://www.prixai.xyz/api/verification/callback

permissions:
  contents: read

concurrency:
  group: prix-verify-\${{ inputs.job_id }}
  cancel-in-progress: false

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      PRIX_JOB_ID: \${{ inputs.job_id }}
      PRIX_JOB_TOKEN: \${{ inputs.token }}
      PRIX_CALLBACK_URL: \${{ inputs.callback_url }}
      GITHUB_TOKEN: \${{ github.token }}
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Setup Python
        uses: actions/setup-python@v5
        with:
          python-version: '3.12'

      - name: Run PRIX baseline vs candidate verification
        run: |
          node <<'EOF'
          const { execFileSync, spawnSync } = require('node:child_process');
          const { createHash } = require('node:crypto');
          const fs = require('node:fs');
          const os = require('node:os');
          const path = require('node:path');

          const url = process.env.PRIX_CALLBACK_URL || 'https://www.prixai.xyz/api/verification/callback';
          const token = process.env.PRIX_JOB_TOKEN;
          const jobId = process.env.PRIX_JOB_ID;
          const sha256 = (data) => createHash('sha256').update(data).digest('hex');

          async function post(action, extra = {}) {
            const res = await fetch(url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + token
              },
              body: JSON.stringify({ id: jobId, action, ...extra }),
              signal: AbortSignal.timeout(30000)
            });
            if (!res.ok) throw new Error('PRIX callback failed: ' + res.status);
            return res.json();
          }

          function runCmd(cwd, cmd, args, timeoutMs = 120000) {
            const r = spawnSync(cmd, args, {
              cwd,
              encoding: 'utf8',
              timeout: timeoutMs,
              maxBuffer: 8 * 1024 * 1024
            });
            const output = String(r.stdout || '') + '\\n' + String(r.stderr || '');
            if (r.error && r.error.code === 'ETIMEDOUT') return { status: 'timeout', output };
            if (r.error) return { status: 'unavailable', output };
            return { status: r.status === 0 ? 'pass' : 'fail', output };
          }

          function parseCount(output) {
            const clean = output.replace(/\\x1b\\[[0-9;]*m/g, '');
            return Number(
              (clean.match(/# tests (\\d+)\\b/) || [])[1] ||
              (clean.match(/Tests:\\s+.*?(\\d+) total/) || [])[1] ||
              (clean.match(/Tests\\s+.*?\\((\\d+)\\)/) || [])[1] ||
              (clean.match(/(\\d+) passed/) || [])[1] ||
              0
            );
          }

          function parseCoverage(output) {
            const clean = output.replace(/\\x1b\\[[0-9;]*m/g, '');
            const m = clean.match(/Lines\\s*:\\s*([0-9.]+)%/) || clean.match(/all files\\s*\\|\\s*([0-9.]+)/i) || clean.match(/TOTAL.*?\\s(\\d+)%/);
            if (!m) return undefined;
            const n = Number(m[1]);
            return Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
          }

          function lockHash(cwd, py) {
            const file = path.join(cwd, py ? 'requirements.txt' : 'package-lock.json');
            if (!fs.existsSync(file)) return null;
            return sha256(fs.readFileSync(file));
          }

          function testArgs(runner, paths, coverage) {
            const args = runner === 'jest'
              ? ['node_modules/jest/bin/jest.js', '--runInBand', '--ci', ...(paths.length ? ['--runTestsByPath', ...paths] : []), ...(coverage ? ['--coverage', '--coverageReporters=text-summary'] : [])]
              : runner === 'vitest'
              ? ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', ...paths, ...(coverage ? ['--coverage', '--coverage.reporter=text-summary'] : [])]
              : runner === 'pytest'
              ? ['-m', 'pytest', '-q', ...paths, ...(coverage ? ['--cov=.', '--cov-report=term'] : [])]
              : ['--test', ...paths, ...(coverage ? ['--experimental-test-coverage'] : [])];
            return { cmd: runner === 'pytest' ? 'python3' : 'node', args };
          }

          function runSuite(cwd, policy, overlayItems, onlyCheck) {
            const py = policy.runner === 'pytest';
            const rootDir = path.resolve(cwd) + path.sep;
            for (const item of overlayItems || []) {
              const target = path.resolve(cwd, item.path);
              if (!target.startsWith(rootDir)) throw new Error('Invalid overlay path');
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, Buffer.from(item.content, 'base64'));
            }
            const checks = {};
            const should = (k) => !onlyCheck || onlyCheck.includes(k);
            if (policy.install && should('install')) {
              const r = py
                ? runCmd(cwd, 'python3', ['-m', 'pip', 'install', '-q', '-r', 'requirements.txt'])
                : runCmd(cwd, 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
              checks.install = { status: r.status };
            }
            if (policy.build && should('build')) {
              const r = py
                ? runCmd(cwd, 'python3', ['-m', 'compileall', '-q', '.'])
                : runCmd(cwd, 'npm', ['run', 'build']);
              checks.build = { status: r.status };
            }
            if (policy.types && should('types')) {
              const r = runCmd(cwd, 'node', ['node_modules/typescript/bin/tsc', '--noEmit']);
              checks.types = { status: r.status };
            }
            if (should('suite')) {
              const t = testArgs(policy.runner, policy.focus || [], !!policy.coverage);
              const r = runCmd(cwd, t.cmd, t.args);
              const obs = { status: r.status, count: parseCount(r.output) };
              if (r.status === 'fail') obs.signature = sha256(r.output.slice(-2000));
              if (policy.coverage) {
                const cov = parseCoverage(r.output);
                if (cov !== undefined) obs.coverage = cov;
              }
              checks.suite = obs;
            }
            if ((policy.tests || []).length && should('regression')) {
              const t = testArgs(policy.runner, policy.tests, false);
              const r = runCmd(cwd, t.cmd, t.args);
              const obs = { status: r.status, count: parseCount(r.output) };
              if (r.status === 'fail') obs.signature = sha256(r.output.slice(-2000));
              checks.regression = obs;
            }
            return { lock: lockHash(cwd, py), checks };
          }

          function checkout(ref, dir) {
            execFileSync('git', ['worktree', 'add', '--detach', dir, ref], { stdio: 'inherit' });
          }

          (async () => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prix-verify-'));
            const baseDir = path.join(root, 'base');
            const candDir = path.join(root, 'cand');
            try {
              const cfg = await post('config', { step: 'preparing' });
              const { baseline, candidate, policy, overlay } = cfg;
              const py = policy.runner === 'pytest';
              const runtime = py
                ? 'python ' + execFileSync('python3', ['-c', 'import platform;print(platform.python_version())'], { encoding: 'utf8' }).trim()
                : 'node ' + process.versions.node;
              const runnerHash = sha256('github-actions:' + runtime);

              checkout(baseline, baseDir);
              await post('heartbeat', { step: 'baseline' });
              const baseRun = runSuite(baseDir, policy, overlay);

              checkout(candidate, candDir);
              await post('heartbeat', { step: 'candidate' });
              const candRun = runSuite(candDir, policy, overlay);

              const baseFails = Object.entries(baseRun.checks).filter(([, v]) => v.status === 'fail').map(([k]) => k);
              const candFails = Object.entries(candRun.checks).filter(([, v]) => v.status === 'fail').map(([k]) => k);

              let retryBaseline;
              if (baseFails.length) {
                await post('heartbeat', { step: 'retry-baseline' });
                retryBaseline = runSuite(baseDir, policy, overlay, baseFails);
              }
              let retryCandidate;
              if (candFails.length) {
                await post('heartbeat', { step: 'retry-candidate' });
                retryCandidate = runSuite(candDir, policy, overlay, candFails);
              }

              await post('finish', {
                step: 'reporting',
                evidence: {
                  image: runnerHash,
                  runtime,
                  baseline: baseRun,
                  candidate: candRun,
                  ...(retryBaseline ? { retryBaseline } : {}),
                  ...(retryCandidate ? { retryCandidate } : {})
                }
              });
            } catch (err) {
              console.error(err);
              await post('abort', { step: 'reporting' }).catch(() => {});
              process.exitCode = 1;
            } finally {
              for (const dir of [baseDir, candDir]) {
                try { execFileSync('git', ['worktree', 'remove', '--force', dir]); } catch {}
              }
              try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
            }
          })();
          EOF
`
}
