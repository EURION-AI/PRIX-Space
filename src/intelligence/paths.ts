/**
 * Shared Universal Path, Module Stem & Test-Link Helpers
 *
 * Used by indexer, audit cycle/coverage checks, and backlog commands
 * so JS/TS, Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, Scala, Swift,
 * Dart, and C/C++ follow one consistent resolution model.
 */

const SOURCE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|kt|kts|cs|rb|php|scala|swift|dart|cpp|cc|cxx|hpp|hh|hxx|c|h)$/i

const TEST_FILE_RE =
  /(^|\/)(__tests__|tests|test|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:py|go|rs)$|(?:Tests?)\.(?:java|kt|cs|php)$|(?:_spec|Spec)\.(?:scala|rb)$|test_[^/]+\.py$/i

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '')
}

export function stripSourceExt(filePath: string): string {
  return normalizeRepoPath(filePath).replace(SOURCE_EXT_RE, '')
}

export function moduleStem(filePath: string): string {
  return normalizeRepoPath(filePath)
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, '')
    .replace(SOURCE_EXT_RE, '')
    .replace(/(?:_test|_spec)$/i, '')
    .replace(/\/(?:index|__init__|mod)$/i, '')
}

export function baseModuleName(filePath: string): string {
  const norm = normalizeRepoPath(filePath)
  const base = norm.split('/').pop() || norm
  return base
    .replace(/^test_/i, '')
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, '')
    .replace(SOURCE_EXT_RE, '')
    .replace(/(?:_test|_spec|Tests?|Spec)$/i, '')
    .toLowerCase()
}

export function isTestFile(filePath: string): boolean {
  return TEST_FILE_RE.test(normalizeRepoPath(filePath))
}

/**
 * Normalizes an import specifier across JS/TS (`./a`, `@/a`), Python (`a.b.c`),
 * Rust (`crate::a::b`), Go (`github.com/org/repo/pkg`), and Java/C# (`a.b.Foo`).
 */
export function normalizeImportStem(imp: string, language?: string): string {
  const raw = imp.trim()
  if (raw.startsWith('.') || raw.startsWith('@/')) {
    return moduleStem(raw.replace(/^@\//, '').replace(/^(?:\.+\/)+/, '')).toLowerCase()
  }
  if (language === 'rust' || raw.includes('::')) {
    return raw
      .replace(/^(?:crate|self|super)::/, '')
      .replace(/::\*$/, '')
      .replace(/::/g, '/')
      .toLowerCase()
  }
  if (language === 'python' || language === 'java' || language === 'kotlin' || language === 'csharp') {
    return raw
      .replace(/^\.+/, '')
      .replace(/\.\*$/, '')
      .replace(/\./g, '/')
      .toLowerCase()
  }
  if (language === 'go' && raw.includes('/')) {
    return raw.toLowerCase()
  }
  return moduleStem(raw).toLowerCase()
}

export function isInternalImport(imp: string, language?: string): boolean {
  if (imp.startsWith('.') || imp.startsWith('@/')) return true
  if (language === 'rust' && /^(?:crate|self|super)::/.test(imp)) return true
  return false
}

export function matchesTestLink(
  filePath: string,
  testImportStems: Set<string>,
  testBaseNames: Set<string>
): boolean {
  const stem = moduleStem(filePath).toLowerCase()
  const base = baseModuleName(filePath)
  if (base && testBaseNames.has(base)) return true
  for (const t of testImportStems) {
    if (!t) continue
    if (stem === t || stem.endsWith('/' + t) || t.endsWith('/' + stem) || stem.endsWith(t) || t.endsWith(stem)) {
      return true
    }
  }
  return false
}

export function matchesAnyImport(
  filePath: string,
  allImportStems: Set<string>
): boolean {
  const stem = moduleStem(filePath).toLowerCase()
  const base = baseModuleName(filePath)
  for (const imp of allImportStems) {
    if (!imp) continue
    if (
      stem === imp ||
      stem.endsWith('/' + imp) ||
      imp.endsWith('/' + stem) ||
      (base && (imp === base || imp.endsWith('/' + base)))
    ) {
      return true
    }
  }
  return false
}
