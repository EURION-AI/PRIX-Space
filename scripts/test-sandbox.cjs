const {
  compare,
  imageId,
  observation,
  command
} = require('../worker/sandbox.cjs')
const {execFileSync} = require('node:child_process')
const {mkdtempSync, writeFileSync, rmSync, mkdirSync} = require('node:fs')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const assert = require('node:assert/strict')
function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'prix-fixture-'))
  try {
    mkdirSync(join(dir, 'repo'))
    for (const [path, body] of Object.entries(files))
      writeFileSync(join(dir, 'repo', path), body)
    return execFileSync('tar', ['-czf', '-', '-C', dir, 'repo'])
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}
async function test() {
  const image = await imageId()
  assert.throws(() => command('node', ['../file']))
  assert.equal(
    observation({output: 'No tests found', code: 0}, true).status,
    'unavailable'
  )
  const files = {
    'isolation.test.js': `const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs')
 test('isolation',()=>{
 assert.equal(process.getuid(),1000)
 assert.equal(process.env.DATABASE_URL,undefined)
 assert.equal(process.env.PRIX_WORKER_TOKEN,undefined)
 assert.equal(fs.existsSync('/var/run/docker.sock'),false)
 assert.deepEqual(Object.keys(require('node:os').networkInterfaces()),['lo'])
 assert.throws(()=>fs.writeFileSync('/etc/probe','x'))
 assert.equal(fs.existsSync('/tmp/leftover'),false)
 fs.writeFileSync('/tmp/leftover','x')
 })`
  }
  const baseline = fixture({...files, 'value.js': 'module.exports=1'})
  const candidate = fixture({...files, 'value.js': 'module.exports=2'})
  const content = Buffer.from(
    "require('node:test')('regression',()=>require('node:assert/strict').equal(require('./value'),2))"
  ).toString('base64')
  const progress = async s => console.log(s)
  const result = await compare(
    image,
    {runner: 'node', tests: ['new.test.js'], focus: ['isolation.test.js']},
    {baseline, candidate, overlay: [{path: 'new.test.js', content}]},
    progress,
    AbortSignal.timeout(120000)
  )
  console.log(result)
  assert.equal(result.baseline.checks.suite.status, 'pass')
  assert.equal(result.baseline.checks.regression.status, 'fail')
  assert.equal(
    result.retryBaseline.checks.regression.signature,
    result.baseline.checks.regression.signature
  )
  assert.equal(result.candidate.checks.regression.status, 'pass')
  const python = fixture({
    'test_sample.py': 'def test_example():\n    assert 1 + 1 == 2\n'
  })
  const py = await compare(
    image,
    {runner: 'pytest', tests: [], focus: [], build: true, coverage: true},
    {baseline: python, candidate: python, overlay: []},
    progress,
    AbortSignal.timeout(90000)
  )
  assert.equal(py.candidate.checks.suite.status, 'pass')
  assert.equal(py.baseline.checks.build.status, 'pass')
  assert.equal(typeof py.candidate.checks.suite.coverage, 'number')
  const {isolation, sandbox} = require('../worker/sandbox.cjs')
  const read = path =>
    execFileSync('docker', ['run', '--rm', ...isolation, image, 'cat', path], {
      encoding: 'utf8'
    })
  const manifests = {
    'package.json': read('/opt/package.json'),
    'package-lock.json': read('/opt/package-lock.json'),
    'tsconfig.json': '{"include":["value.ts"]}',
    'value.ts': 'export const value:number=1'
  }
  for (const runner of ['jest', 'vitest']) {
    const testFile =
      runner === 'vitest'
        ? "import {it,expect} from 'vitest';import {value} from './subject.js';it('works',()=>expect(value).toBe(1))"
        : "test('works',()=>expect(require('./subject.js').value).toBe(1))"
    const {report} = await sandbox(
      image,
      fixture({
        ...manifests,
        'subject.js': 'exports.value=1',
        'fixture.test.js': testFile
      }),
      {runner, tests: [], types: true, install: true, coverage: true},
      [],
      [],
      AbortSignal.timeout(120000)
    )
    console.log(runner, report.checks)
    assert.equal(report.checks.install.status, 'pass')
    assert.equal(report.checks.types.status, 'pass')
    assert.equal(report.checks.suite.status, 'pass')
    assert.equal(typeof report.checks.suite.coverage, 'number')
  }
  const pkg = JSON.stringify({
    name: 'fixture',
    version: '1.0.0',
    scripts: {postinstall: 'exit 1', build: 'node --check value.js'}
  })
  const lock = JSON.stringify({
    name: 'fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {'': {name: 'fixture', version: '1.0.0'}}
  })
  const npm = fixture({
    ...files,
    'value.js': 'module.exports=1',
    'package.json': pkg,
    'package-lock.json': lock
  })
  const locked = await compare(
    image,
    {
      runner: 'node',
      tests: [],
      focus: [],
      install: true,
      build: true,
      coverage: true
    },
    {baseline: npm, candidate: npm, overlay: []},
    progress,
    AbortSignal.timeout(90000)
  )
  assert.equal(typeof locked.candidate.checks.suite.coverage, 'number')
  assert.equal(locked.baseline.checks.install.status, 'pass')
  assert.equal(locked.baseline.lock, locked.candidate.lock)
  assert.equal(locked.candidate.checks.build.status, 'pass')
  const bad = fixture({'value.js': 'module.exports=1'})
  const missing = await compare(
    image,
    {runner: 'node', tests: [], focus: [], install: true},
    {baseline: bad, candidate: bad, overlay: []},
    progress,
    AbortSignal.timeout(90000)
  )
  assert.equal(missing.baseline.checks.install.status, 'unavailable')
  const hang = fixture({'loop.test.js': 'setInterval(()=>{},1000)'})
  await assert.rejects(
    compare(
      image,
      {runner: 'node', tests: [], focus: []},
      {baseline: hang, candidate: hang, overlay: []},
      progress,
      AbortSignal.timeout(4000)
    ),
    /cancelled/
  )
  console.log(
    'PASS sandbox isolation, stable regression replay, pytest and cancellation'
  )
}
module.exports = {fixture}
if (require.main === module)
  test().catch(e => {
    console.error(e)
    process.exitCode = 1
  })
