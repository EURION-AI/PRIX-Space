'use strict'
const {spawn} = require('node:child_process')
const {randomUUID, createHash} = require('node:crypto')
const hash = data => createHash('sha256').update(data).digest('hex')
const max = 1024 * 1024
function docker(args, input, signal, timeout = 60000, limit = max) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      windowsHide: true,
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        DOCKER_HOST: process.env.DOCKER_HOST
      }
    })
    const chunks = []
    let bytes = 0,
      reason
    function stop(why) {
      reason = why
      child.kill('SIGKILL')
    }
    const cancel = () => stop('cancelled')
    const timer = setTimeout(() => stop('timeout'), timeout)
    signal?.addEventListener('abort', cancel, {once: true})
    if (signal?.aborted) cancel()
    child.on('error', reject)
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    for (const pipe of [child.stdout, child.stderr])
      pipe.on('data', b => {
        bytes += b.length
        if (bytes <= limit) chunks.push(b)
        else stop('unavailable')
      })
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (reason === 'cancelled') return reject(Error('cancelled'))
      resolve({code, reason, output: Buffer.concat(chunks).toString('utf8')})
    })
  })
}
async function imageId() {
  const image = process.env.PRIX_IMAGE || 'prix-verifier:local'
  const result = await docker([
    'image',
    'inspect',
    '--format',
    '{{.Id}}',
    image
  ])
  const id = result.output.trim()
  if (result.code || !/^sha256:[a-f0-9]{64}$/.test(id))
    throw Error('Build the verifier image first')
  return id
}
const safe = p =>
  /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,179}$/.test(p) &&
  !p.includes('..') &&
  !p.includes('//')
function command(runner, paths) {
  if (!paths.every(safe)) throw Error('invalid test path')
  switch (runner) {
    case 'node':
      return ['node', '--test', ...paths]
    case 'jest':
      return [
        'node',
        'node_modules/jest/bin/jest.js',
        '--runInBand',
        '--ci',
        ...(paths.length ? ['--runTestsByPath', ...paths] : [])
      ]
    case 'vitest':
      return [
        'node',
        'node_modules/vitest/vitest.mjs',
        'run',
        '--maxWorkers=1',
        ...paths
      ]
    case 'pytest':
      return ['python3', '-m', 'pytest', '-q', ...paths]
    default:
      throw Error('unsupported runner')
  }
}
function observation(r, test = false) {
  if (r.reason) return {status: r.reason}
  const clean = r.output.replace(/\x1b\[[0-9;]*m/g, '')
  const count =
    Number(
      clean.match(/# tests (\d+)\b/)?.[1] ||
        clean.match(/Tests:\s+.*?(\d+) total/)?.[1] ||
        clean.match(/Tests\s+.*?\((\d+)\)/)?.[1] ||
        0
    ) ||
    [...clean.matchAll(/\b(\d+) (?:passed|failed|errors?)\b/g)].reduce(
      (n, m) => n + Number(m[1]),
      0
    )
  if (
    r.code === null ||
    r.code >= 125 ||
    /Cannot find module .*node_modules\/(?:jest|vitest)|No module named pytest|ENOTCACHED|ENETUNREACH|EAI_AGAIN|ECONNREFUSED|ENOSPC|EACCES|out of memory|no tests (?:found|ran)|no test files/i.test(
      clean
    ) ||
    (test &&
      (!count ||
        /# (?:skipped|todo) [1-9]|\b[1-9]\d* (?:skipped|todo|pending|xfailed)\b/i.test(
          clean
        )))
  )
    return {status: 'unavailable'}
  const result = {status: r.code === 0 ? 'pass' : 'fail'}
  if (test) result.count = count
  const measured = clean.match(
    /(?:all files\s*\|\s*|Lines\s*:\s*|^TOTAL\s+\d+\s+\d+\s+)([0-9.]+)\s*(?:%|\|)/im
  )
  if (test && measured && Number(measured[1]) <= 100)
    result.coverage = Number(measured[1])
  if (r.code)
    result.signature = hash(
      clean
        .split('\n')
        .filter(
          l =>
            /error|fail|assert|expected|^not ok|^E\s/i.test(l) &&
            !/duration|time_ms/.test(l)
        )
        .join('\n')
        .replace(/\d+(\.\d+)?\s*(ms|s)\b/g, '')
        .trim() || clean
    )
  return result
}
const isolation = [
  '--network=none',
  '--read-only',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--pids-limit=100',
  '--cpus=1',
  '--memory=1g',
  '--memory-swap=1g',
  '--ulimit',
  'nofile=1024:1024',
  '--tmpfs',
  '/work:rw,exec,nosuid,nodev,size=640m,uid=1000,gid=1000',
  '--tmpfs',
  '/tmp:rw,noexec,nosuid,nodev,size=256m,uid=1000,gid=1000',
  '--user=1000:1000',
  '--log-driver=none',
  '--init',
  '--pull=never'
]
async function sandbox(image, archive, policy, focus, overlay, signal) {
  const name = 'prix-' + randomUUID()
  const exec = (args, input, ms) =>
    docker(['exec', '-i', name, ...args], input, signal, ms)
  const checks = {}
  try {
    const started = await docker(
      ['run', '-d', '--rm', '--name', name, ...isolation, image],
      null,
      signal,
      20000
    )
    if (started.code !== 0) throw Error('sandbox startup failed')
    const unpack = await exec(
      [
        'tar',
        '--extract',
        '--gzip',
        '--no-same-owner',
        '--no-same-permissions',
        '--strip-components=1',
        '-f',
        '-'
      ],
      archive,
      20000
    )
    if (unpack.code !== 0) throw Error('invalid archive')
    const py = policy.runner === 'pytest'
    const runtime = await exec([py ? 'python3' : 'node', '--version'])
    if (runtime.code !== 0) throw Error('runtime unavailable')
    const version =
      (py ? 'python ' : 'node ') +
      runtime.output.trim().replace(/^(Python |v)/, '')
    const lock = await exec([
      'sha256sum',
      py ? 'requirements.txt' : 'package-lock.json'
    ])
    const report = {
      lock: lock.code === 0 ? lock.output.split(' ')[0] : null,
      checks
    }
    const finish = () => ({version, report})
    // Transfer only approved test files. Resolve paths inside the disposable environment.
    const applyTests = async () => {
      const patch = await exec(
        [
          'node',
          '-e',
          "const fs=require('fs'),p=require('path');for(const {path,content} of JSON.parse(fs.readFileSync(0,'utf8'))){\n const dest=p.resolve(path);if(!dest.startsWith('/work/'))process.exit(1);\n fs.mkdirSync(p.dirname(dest),{recursive:true});if(fs.realpathSync(p.dirname(dest))!==p.dirname(dest))process.exit(1);\n if(fs.existsSync(dest))fs.unlinkSync(dest);fs.writeFileSync(dest,Buffer.from(content,'base64'),{flag:'wx'})\n}"
        ],
        JSON.stringify(overlay)
      )
      if (patch.code !== 0) throw Error('test overlay unavailable')
    }
    if (policy.install) {
      if (!report.lock) {
        checks.install = {status: 'unavailable'}
        return finish()
      }
      const install = py
        ? [
            'python3',
            '-m',
            'pip',
            'install',
            '--no-index',
            '--only-binary=:all:',
            '--find-links=/opt/wheels',
            '--target=/work/.prix-deps',
            '-r',
            'requirements.txt'
          ]
        : [
            'npm',
            'ci',
            '--offline',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            '--cache=/tmp/cache'
          ]
      if (
        !py &&
        (await exec(['cp', '-r', '/opt/cache', '/tmp/cache'])).code !== 0
      ) {
        checks.install = {status: 'unavailable'}
        return finish()
      }
      checks.install = observation(await exec(install))
      if (checks.install.status !== 'pass') return finish()
    }
    if (policy.build) {
      checks.build = observation(
        await exec(
          py
            ? ['python3', '-m', 'compileall', '-q', '.']
            : ['npm', 'run', 'build', '--offline']
        )
      )
      if (!['pass', 'fail'].includes(checks.build.status)) return finish()
    }
    if (policy.types) {
      checks.types = observation(
        await exec(['node', 'node_modules/typescript/bin/tsc', '--noEmit'])
      )
      if (!['pass', 'fail'].includes(checks.types.status)) return finish()
    }
    const run = async (paths, coverage = false) => {
      const args = command(policy.runner, paths)
      if (coverage)
        args.push(
          ...{
            node: ['--experimental-test-coverage'],
            jest: ['--coverage', '--coverageReporters=text-summary'],
            vitest: ['--coverage', '--coverage.reporter=text-summary'],
            pytest: ['--cov=.', '--cov-report=term']
          }[policy.runner]
        )
      return observation(
        await exec([
          ...(py ? ['env', 'PYTHONPATH=/work/.prix-deps'] : []),
          ...args
        ]),
        true
      )
    }
    checks.suite = await run(focus, policy.coverage)
    if (policy.tests.length && ['pass', 'fail'].includes(checks.suite.status)) {
      await applyTests()
      checks.regression = await run(policy.tests)
    }
    return finish()
  } finally {
    await docker(['rm', '-f', name], null, null, 15000)
  }
}
async function compare(image, policy, inputs, progress, signal) {
  const evidence = {image: image.slice(7)}
  for (const key of ['baseline', 'candidate']) {
    const run = async step => {
      await progress(step)
      const {version, report} = await sandbox(
        image,
        inputs[key],
        policy,
        policy.focus,
        inputs.overlay,
        signal
      )
      if (evidence.runtime && version !== evidence.runtime)
        throw Error('runtime mismatch')
      evidence.runtime = version
      return report
    }
    const report = await run(key)
    evidence[key] = report
    if (Object.values(report.checks).some(c => c.status === 'fail')) {
      evidence[key === 'baseline' ? 'retryBaseline' : 'retryCandidate'] =
        await run('retry-' + key)
    }
  }
  return evidence
}
module.exports = {compare, command, observation, imageId, isolation, sandbox}
