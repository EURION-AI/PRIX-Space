const guidance = {
  TypeScript: [
    'TypeScript compilation failed',
    'Run tsc --noEmit with the workflow tsconfig and inspect the first reported type error.'
  ],
  Jest: [
    'A test suite failed',
    'Run the failing suite with Jest --runInBand and inspect the first assertion or setup error.'
  ],
  Pytest: [
    'A pytest suite failed',
    'Run pytest -q on the failing test file and inspect the first assertion or fixture error.'
  ],
  Go: [
    'A Go build or test failed',
    'Run go test -v ./... on the failing package and inspect the first reported error.'
  ],
  Rust: [
    'A Rust compile or test check failed',
    'Run cargo test (or cargo check) and inspect the first reported error code.'
  ],
  Dotnet: [
    'A .NET build or test failed',
    'Run dotnet test and inspect the first reported compiler code or assertion error.'
  ],
  JUnit: [
    'A Java/Kotlin build or test failed',
    'Run mvn test or ./gradlew test and inspect the first failing test or compiler error.'
  ],
  Mypy: [
    'Mypy type checking failed',
    'Run mypy on the reported file and resolve the first type incompatibility.'
  ],
  Ruff: [
    'Python lint reported an error',
    'Run ruff check (or flake8) with the project config and fix the reported rule.'
  ],
  ESLint: [
    'Lint reported an error',
    'Run ESLint with the same project configuration and correct the reported violation.'
  ],
  Dependency: [
    'Module or dependency resolution failed',
    'Compare the lockfile, workspace paths and runtime version with the install step.'
  ],
  Credentials: [
    'Authentication or configuration may be missing',
    'Check the workflow environment and fork restrictions. Keep secrets out of PR comments.'
  ],
  Infrastructure: [
    'The runner reported a service or network problem',
    'Check provider status and runner connectivity before changing code.'
  ],
  Timeout: [
    'The job timed out',
    'Inspect the last running step for a hang or resource limit.'
  ],
  Unknown: [
    'No recognized error in the inspected output',
    'Open the failing step and check the earliest error.'
  ],
  Unavailable: [
    'Job log unavailable',
    'Check Actions read access and log retention, then retry.'
  ]
} as const

export type Diagnosis = {
  kind: keyof typeof guidance
  code?: string
  rule?: string
  errorType?: string
  file?: string
  line?: number
  related?: {
    kind: 'TypeScript' | 'Jest' | 'ESLint' | 'Pytest' | 'Go' | 'Rust'
    code?: string
    file?: string
    line?: number
  }
}

const descriptions: Record<Diagnosis['kind'], string> = {
  Jest: 'A suite can fail during setup before any assertion runs. Look for the first stack frame in your project.',
  Pytest: 'A pytest run failed on an assertion, exception, or fixture setup.',
  Go: 'Go reported a compilation or test failure.',
  Rust: 'Rust compiler or cargo test reported a failure.',
  Dotnet: 'The .NET compiler or test host reported a failure.',
  JUnit: 'The JVM compiler or test runner reported a failure.',
  Mypy: 'Static Python type checking rejected the module.',
  Ruff: 'Check the reported lint rule code against the project configuration.',
  TypeScript:
    'The compiler rejected the build. Later errors can follow from the first invalid type.',
  ESLint:
    'Check the first rule violation and whether the runner uses the expected lint configuration.',
  Dependency:
    'The runner could not resolve the requested dependency graph or module path.',
  Credentials:
    'A required value may be unavailable in this event or environment.',
  Infrastructure:
    'One connection failure cannot establish that a test is flaky.',
  Timeout: 'The time limit expired before the job completed.',
  Unknown:
    'Only the first MiB of each log is inspected. The failure may appear later or use a different format.',
  Unavailable: 'Without a readable log the cause cannot be determined.'
}

const compilerMessages: Record<string, string> = {
  TS2322: 'The assigned value is incompatible with the declared type.',
  TS2307: 'The compiler could not resolve a module or its type declarations.',
  TS18047: 'The value may be null. Check the control flow before access.',
  TS18048: 'The value may be undefined. Check the control flow before access.',
  TS2339: 'The property is missing from the inferred type.',
  TS2345: 'An argument is incompatible with the parameter type.',
  E0308: 'Mismatched types reported by rustc.',
  E0425: 'Cannot find value or symbol in this scope.',
  E0382: 'Value used after move (ownership violation).',
  CS0029: 'Cannot implicitly convert between the reported C# types.',
  CS0103: 'The name does not exist in the current C# context.',
  F401: 'Module imported but unused.',
  E501: 'Line exceeds configured maximum length.'
}

const SAFE_ERROR_TYPES = new Set([
  'AssertionError',
  'TypeError',
  'ReferenceError',
  'SyntaxError',
  'RangeError',
  'ValueError',
  'KeyError',
  'AttributeError',
  'ImportError',
  'ModuleNotFoundError',
  'ZeroDivisionError',
  'NullPointerException',
  'IllegalArgumentException'
])

export function explain(d: Diagnosis, detailed: boolean) {
  const [title, action] = guidance[d.kind]
  const detail = detailed
    ? ' ' + (compilerMessages[d.code ?? ''] ?? descriptions[d.kind])
    : ''
  const tagParts: string[] = []
  if (d.code) tagParts.push(d.code)
  if (d.rule) tagParts.push('`' + d.rule + '`')
  if (d.errorType) tagParts.push('`' + d.errorType + '`')
  const tag = tagParts.length ? ' (' + tagParts.join(' · ') + ')' : ''
  const loc = d.file ? ' · `' + d.file + (d.line ? ':' + d.line : '') + '`' : ''
  const also =
    d.related?.kind === 'Jest'
      ? ' Also observed: ' +
        (d.related.file
          ? 'test failure in `' + d.related.file + '`'
          : 'test suite failure') +
        '.'
      : ''
  return '**' + title + '**' + tag + loc + detail + also + '  \n' + action
}

// Publish only fixed labels, allowlisted compiler/lint codes, safe exception
// class names, and paths independently confirmed by GitHub's PR file list.
// Never interpolate arbitrary log excerpts.
export function diagnose(log: string, files: Set<string>): Diagnosis {
  const confirmedFiles = [...files].filter(f =>
    /^[a-zA-Z0-9_./-]{1,180}$/.test(f)
  )
  const matchConfirmed = (rawPrefix: string): string | undefined => {
    const normalized = rawPrefix
      .replace(/\\/g, '/')
      .replace(/^##\[error\]/, '')
      .replace(/^file:\/\/\/?/, '')
      .replace(/^-->\s*/, '')
    return confirmedFiles
      .filter(f => normalized === f || normalized.endsWith('/' + f))
      .sort((a, b) => b.length - a.length)[0]
  }
  const safeLine = (raw: string | undefined): number | undefined => {
    const n = Number(raw)
    return Number.isSafeInteger(n) && n > 0 ? n : undefined
  }
  const extractErrorType = (line: string): string | undefined => {
    const m = /\b([A-Z][a-zA-Z]+(?:Error|Exception))\b/.exec(line)
    return m && SAFE_ERROR_TYPES.has(m[1]) ? m[1] : undefined
  }

  let lintPath = ''
  let sawJestFailure = false
  let pendingRustCode: string | undefined
  let firstConfirmedJest: Diagnosis | null = null
  let firstConfirmedLint: Diagnosis | null = null
  let firstConfirmedMulti: Diagnosis | null = null
  let firstStackMatch: {file: string; line?: number} | null = null
  let firstUnconfirmed: Diagnosis | null = null
  let firstFallback: Diagnosis | null = null

  for (const raw of log.split('\n')) {
    const line = raw
      .slice(0, 4096)
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/^\S+Z\s+/, '')
      .trim()
    if (!line || /^(?:##\[command\]|\[command\]|Run |[$>]\s)/.test(line))
      continue

    const ts = /\berror (TS\d{3,5})\b/i.exec(line)
    const test = /^(?:##\[error\])?FAIL\s+(.+?\.[cm]?[jt]sx?)\b/.exec(line)
    const lint =
      /\b(\d+):\d+\s+error\s|ESLint:|##\[error\].*\s[\w-]+\/[\w-]+$/.exec(line)

    if (!ts && !test && !lint) {
      // Multi-language structured diagnostics (allowlisted codes/classes + confirmed PR paths only)
      const rustErr = /^error\[(E\d{4})\]:/.exec(line)
      if (rustErr) {
        pendingRustCode = rustErr[1]
        firstUnconfirmed ??= {kind: 'Rust', code: rustErr[1]}
        continue
      }
      if (pendingRustCode) {
        const rustLoc = /^-->\s+([^:\s]+):(\d+):\d+/.exec(line)
        if (rustLoc) {
          const rf = matchConfirmed(rustLoc[1])
          const diag: Diagnosis = {
            kind: 'Rust',
            code: pendingRustCode,
            ...(rf ? {file: rf, line: safeLine(rustLoc[2])} : {})
          }
          pendingRustCode = undefined
          if (rf) return diag
          firstUnconfirmed ??= diag
          continue
        }
      }
      const rustTestFail = /^test\s+[\w:]+\s+\.\.\.\s+FAILED$/.exec(line)
      if (rustTestFail) {
        firstFallback ??= {kind: 'Rust'}
        continue
      }

      const csErr = /^([^(\s]+\.cs)\((\d+),\d+\):\s+error\s+(CS\d{4}):/i.exec(line)
      if (csErr) {
        const cf = matchConfirmed(csErr[1])
        const diag: Diagnosis = {
          kind: 'Dotnet',
          code: csErr[3].toUpperCase(),
          ...(cf ? {file: cf, line: safeLine(csErr[2])} : {})
        }
        if (cf) return diag
        firstUnconfirmed ??= diag
        continue
      }
      if (/^\s*Failed\s+[\w.]+\s+\[\d+/.test(line)) {
        firstFallback ??= {kind: 'Dotnet'}
        continue
      }

      const pyMypy = /^([^:\s]+\.py):(\d+)(?::\d+)?:\s+error:\s.*\[([a-z-]+)\]$/.exec(line)
      if (pyMypy) {
        const pf = matchConfirmed(pyMypy[1])
        const diag: Diagnosis = {
          kind: 'Mypy',
          rule: pyMypy[3],
          ...(pf ? {file: pf, line: safeLine(pyMypy[2])} : {})
        }
        if (pf) firstConfirmedMulti ??= diag
        else firstUnconfirmed ??= diag
        continue
      }

      const pyRuff = /^([^:\s]+\.py):(\d+):\d+:\s+([A-Z]+\d{3,4})\b/.exec(line)
      if (pyRuff) {
        const pf = matchConfirmed(pyRuff[1])
        const diag: Diagnosis = {
          kind: 'Ruff',
          code: pyRuff[3],
          ...(pf ? {file: pf, line: safeLine(pyRuff[2])} : {})
        }
        if (pf) firstConfirmedMulti ??= diag
        else firstUnconfirmed ??= diag
        continue
      }

      const pytestFail = /^FAILED\s+([^\s:]+\.py)::/.exec(line)
      if (pytestFail) {
        const pf = matchConfirmed(pytestFail[1])
        const errType = extractErrorType(line)
        const diag: Diagnosis = {
          kind: 'Pytest',
          ...(pf ? {file: pf} : {}),
          ...(errType ? {errorType: errType} : {})
        }
        if (pf) firstConfirmedMulti ??= diag
        else firstUnconfirmed ??= diag
        continue
      }
      const pytestLoc = /^E\s+([A-Z][a-zA-Z]+(?:Error|Exception)):/.exec(line)
      if (pytestLoc && firstConfirmedMulti?.kind === 'Pytest' && !firstConfirmedMulti.errorType) {
        const et = extractErrorType(line)
        if (et) firstConfirmedMulti.errorType = et
      }

      const goFail = /^---\s+FAIL:\s+Test[A-Za-z0-9_]+/.exec(line)
      if (goFail) {
        firstFallback ??= {kind: 'Go'}
        continue
      }
      const goLoc = /^([^:\s]+\.go):(\d+):(?:\d+:)?\s/.exec(line)
      if (goLoc) {
        const gf = matchConfirmed(goLoc[1])
        if (gf) firstConfirmedMulti ??= {kind: 'Go', file: gf, line: safeLine(goLoc[2])}
        continue
      }

      const javaErr = /^([^:\s]+\.(?:java|kt)):(\d+):\s+error:/.exec(line)
      if (javaErr) {
        const jf = matchConfirmed(javaErr[1])
        const diag: Diagnosis = {
          kind: 'JUnit',
          ...(jf ? {file: jf, line: safeLine(javaErr[2])} : {})
        }
        if (jf) return diag
        firstUnconfirmed ??= diag
        continue
      }
      if (/Tests run:\s*\d+,\s*Failures:\s*[1-9]/.test(line)) {
        firstFallback ??= {kind: 'JUnit'}
        continue
      }

      if (sawJestFailure && !firstStackMatch) {
        const frame =
          /\(([^()\s]+\.[cm]?[jt]sx?):(\d+):\d+\)|^at\s+([^()\s]+\.[cm]?[jt]sx?):(\d+):\d+/.exec(
            line
          )
        if (frame) {
          const framePath = frame[1] || frame[3]
          const frameFile = matchConfirmed(framePath)
          if (frameFile) {
            firstStackMatch = {
              file: frameFile,
              line: safeLine(frame[2] || frame[4])
            }
          }
        }
      }
      if (!firstFallback) {
        if (
          /Cannot find (?:module|package)|npm (?:ERR!|error) (?:code )?ERESOLVE|ERR_MODULE_NOT_FOUND|ModuleNotFoundError/i.test(
            line
          )
        )
          firstFallback = {kind: 'Dependency'}
        else if (
          /credentials could not be loaded|missing required (?:secret|environment variable)|bad credentials/i.test(
            line
          )
        )
          firstFallback = {kind: 'Credentials'}
        else if (
          /ECONNRESET|EAI_AGAIN|503 Service Unavailable|lost communication with the server/i.test(
            line
          )
        )
          firstFallback = {kind: 'Infrastructure'}
      }
      if (/^(?:\/|[A-Za-z]:\\).*\.[cm]?[jt]sx?$/.test(line)) lintPath = line
      continue
    }

    const location = /(?:\((\d+),\d+\)|:(\d+):\d+)[ :\-]*$/.exec(
      line.slice(0, ts?.index ?? lint?.index).trim()
    )
    const prefix =
      test?.[1] ?? (location ? line.slice(0, location.index) : lintPath)
    const file = matchConfirmed(prefix)
    const row = Number(location?.[1] || location?.[2] || lint?.[1])
    const parsedLine =
      file && Number.isSafeInteger(row) && row > 0 ? row : undefined

    if (ts) {
      const diag: Diagnosis = {
        kind: 'TypeScript',
        code: ts[1].toUpperCase(),
        file,
        line: parsedLine,
        ...(sawJestFailure
          ? {
              related: {
                kind: 'Jest',
                ...(firstConfirmedJest?.file
                  ? {file: firstConfirmedJest.file}
                  : {})
              }
            }
          : {})
      }
      if (file) return diag
      firstUnconfirmed ??= diag
      continue
    }
    if (test) {
      sawJestFailure = true
      if (file) firstConfirmedJest ??= {kind: 'Jest', file}
      continue
    }
    const eslintRuleMatch =
      /\s((?:@[\w-]+\/)?[\w-]+(?:\/[\w-]+)?)$/.exec(line)
    const eslintRule =
      eslintRuleMatch &&
      eslintRuleMatch[1].includes('-') &&
      !eslintRuleMatch[1].startsWith('http') &&
      /^(?:@[\w-]+\/)?[a-z][\w-/]{2,60}$/.test(eslintRuleMatch[1])
        ? eslintRuleMatch[1]
        : undefined
    const lintDiag: Diagnosis = {
      kind: 'ESLint',
      file,
      line: parsedLine,
      ...(eslintRule ? {rule: eslintRule} : {})
    }
    if (file) firstConfirmedLint ??= lintDiag
    else firstUnconfirmed ??= lintDiag
  }
  if (firstConfirmedLint)
    return sawJestFailure
      ? {
          ...firstConfirmedLint,
          related: {
            kind: 'Jest',
            ...(firstConfirmedJest?.file
              ? {file: firstConfirmedJest.file}
              : {})
          }
        }
      : firstConfirmedLint
  if (firstConfirmedMulti) return firstConfirmedMulti
  if (firstConfirmedJest) return firstConfirmedJest
  if (sawJestFailure)
    return {
      kind: 'Jest',
      ...(firstStackMatch
        ? {file: firstStackMatch.file, line: firstStackMatch.line}
        : {})
    }
  return firstUnconfirmed ?? firstFallback ?? {kind: 'Unknown'}
}
