const guidance = {
  TypeScript: [
    'TypeScript compilation failed',
    'Run tsc --noEmit with the workflow tsconfig and inspect the first reported type error.'
  ],
  Jest: [
    'A test suite failed',
    'Run the failing suite with Jest --runInBand and inspect the first assertion or setup error.'
  ],
  ESLint: [
    'Lint reported an error',
    'Run ESLint with the same project configuration and correct the reported violation.'
  ],
  Dependency: [
    'Module or dependency resolution failed',
    'Compare the lockfile, workspace paths and Node version with the install step.'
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
  file?: string
  line?: number
}

const descriptions: Record<Diagnosis['kind'], string> = {
  Jest: 'A suite can fail during setup before any assertion runs. Look for the first stack frame in your project.',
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
  TS2345: 'An argument is incompatible with the parameter type.'
}

export function explain(d: Diagnosis, detailed: boolean) {
  const [title, action] = guidance[d.kind]
  const detail = detailed
    ? ' ' + (compilerMessages[d.code ?? ''] ?? descriptions[d.kind])
    : ''
  return (
    '**' +
    title +
    '**' +
    (d.code ? ' (' + d.code + ')' : '') +
    (d.file ? ' · `' + d.file + (d.line ? ':' + d.line : '') + '`' : '') +
    detail +
    '  \n' +
    action
  )
}

// Publish only fixed labels, numeric compiler codes and paths independently
// confirmed by GitHub's PR file list. Never interpolate log excerpts.
export function diagnose(log: string, files: Set<string>): Diagnosis {
  let lintPath = ''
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
      if (
        /Cannot find (?:module|package)|npm (?:ERR!|error) (?:code )?ERESOLVE|ERR_MODULE_NOT_FOUND/i.test(
          line
        )
      )
        return {kind: 'Dependency'}
      if (
        /credentials could not be loaded|missing required (?:secret|environment variable)|bad credentials/i.test(
          line
        )
      )
        return {kind: 'Credentials'}
      if (
        /ECONNRESET|EAI_AGAIN|503 Service Unavailable|lost communication with the server/i.test(
          line
        )
      )
        return {kind: 'Infrastructure'}
      if (/^(?:\/|[A-Za-z]:\\).*\.[cm]?[jt]sx?$/.test(line)) lintPath = line
      continue
    }
    const location = /(?:\((\d+),\d+\)|:(\d+):\d+)[ :\-]*$/.exec(
      line.slice(0, ts?.index ?? lint?.index).trim()
    )
    const prefix = (
      test?.[1] ?? (location ? line.slice(0, location.index) : lintPath)
    )
      .replace(/\\/g, '/')
      .replace(/^##\[error\]/, '')
    const file = [...files]
      .filter(
        f =>
          /^[a-zA-Z0-9_./-]{1,180}$/.test(f) &&
          (prefix === f || prefix.endsWith('/' + f))
      )
      .sort((a, b) => b.length - a.length)[0]
    const row = Number(location?.[1] || location?.[2] || lint?.[1])
    return {
      kind: ts ? 'TypeScript' : test ? 'Jest' : 'ESLint',
      code: ts?.[1].toUpperCase(),
      file,
      line: file && Number.isSafeInteger(row) && row > 0 ? row : undefined
    }
  }
  return {kind: 'Unknown'}
}
