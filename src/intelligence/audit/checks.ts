import {createHash} from 'node:crypto'
import {isTestFile, type IndexedFileEntry} from '../indexer'
import {baseModuleName, matchesAnyImport, matchesTestLink, normalizeImportStem} from '../paths'
import type {RepoMemoryRecord} from '../memory'
import {detectCircularDependencies} from './cycles'
import type {AuditFindingInput, AuditScope, FindingSeverity} from './types'

const ANALYZED_CODE_LANGS = new Set([
  'typescript', 'tsx', 'javascript', 'jsx', 'python', 'go', 'rust',
  'java', 'kotlin', 'csharp', 'php', 'ruby', 'cpp', 'c', 'scala', 'swift', 'dart'
])

const SCOPE_CATEGORIES: Record<AuditScope, Set<string> | null> = {
  full: null,
  performance: new Set(['performance', 'react', 'reliability']),
  dependencies: new Set(['dependencies']),
  database: new Set(['database']),
  architecture: new Set(['architecture', 'maintainability', 'quality', 'testing', 'security'])
}

/**
 * Stable finding identity independent of line-number drift.
 */
export function buildFindingKey(category: string, rule: string, filePath: string, symbolOrSig: string): string {
  const norm = [
    category.toLowerCase().trim(),
    rule.toLowerCase().trim(),
    filePath.replace(/\\/g, '/').toLowerCase().trim(),
    symbolOrSig.replace(/\s+/g, ' ').toLowerCase().trim().slice(0, 120)
  ]
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 24)
}

/**
 * Runs deterministic repository-wide health checks over indexed artifacts.
 */
export function analyzeIndexedEntries(
  entries: IndexedFileEntry[],
  scope: AuditScope = 'full',
  memories: RepoMemoryRecord[] = []
): AuditFindingInput[] {
  const findings: AuditFindingInput[] = []
  const allowedCats = SCOPE_CATEGORIES[scope]
  const matchMemory = (text: string) =>
    memories
      .filter(m =>
        text
          .toLowerCase()
          .includes(m.category.toLowerCase()) ||
        m.ruleText
          .toLowerCase()
          .split(/\s+/)
          .filter(w => w.length > 5)
          .some(w => text.toLowerCase().includes(w))
      )
      .map(m => m.id)
      .slice(0, 5)

  const push = (f: AuditFindingInput) => {
    if (allowedCats && !allowedCats.has(f.category)) return
    const influenced = matchMemory(`${f.category} ${f.title} ${f.filePath}`)
    findings.push({...f, influencedByMemoryIds: influenced})
  }

  // 1. Circular dependencies
  for (const cycle of detectCircularDependencies(entries)) {
    const first = cycle[0]
    const label = cycle.join(' -> ')
    push({
      findingKey: buildFindingKey('architecture', 'circular-dependency', first, [...cycle].sort().join('|')),
      severity: 'medium',
      confidence: 'high',
      category: 'architecture',
      classification: 'confirmed',
      filePath: first,
      startLine: 1,
      endLine: 1,
      title: `Circular dependency detected (${cycle.length - 1} modules)`,
      evidence: `Import cycle: ${label}`,
      impact: 'Causes brittle initialization order, harder unit testing, and bundling hazards.',
      reproduction: `Trace imports starting at ${first} through the listed cycle.`,
      recommendedFix: 'Extract shared types or helpers into a leaf module imported by both sides.',
      verificationMethod: 'Re-run `!prix audit --architecture` and confirm the cycle is gone.'
    })
  }

  // 2. Unused package dependencies
  const pkgEntries = entries.filter(e => e.filePath.endsWith('package.json'))
  const allImportedPkgs = new Set<string>()
  for (const e of entries) {
    if (e.filePath.endsWith('package.json') || e.filePath.endsWith('requirements.txt')) continue
    for (const d of e.dependencies) allImportedPkgs.add(d)
  }
  const IGNORED_DEPS = new Set([
    'typescript', 'ts-jest', 'jest', 'vitest', 'eslint', 'prettier', 'ts-node',
    'tailwindcss', 'postcss', 'autoprefixer', 'globals', 'eslint-config-prettier',
    'eslint-plugin-import', 'eslint-plugin-jest', 'eslint-plugin-prettier',
    '@typescript-eslint/eslint-plugin', '@typescript-eslint/parser', 'typescript-eslint'
  ])
  for (const pkg of pkgEntries) {
    for (const dep of pkg.dependencies) {
      if (dep.startsWith('@types/') || IGNORED_DEPS.has(dep)) continue
      if (!allImportedPkgs.has(dep)) {
        push({
          findingKey: buildFindingKey('dependencies', 'unused-dependency', pkg.filePath, dep),
          severity: 'low',
          confidence: 'medium',
          category: 'dependencies',
          classification: 'hypothetical',
          filePath: pkg.filePath,
          startLine: 1,
          endLine: 1,
          title: `Potentially unused dependency: ${dep}`,
          evidence: `Declared in ${pkg.filePath} but no static import matched in indexed source files.`,
          impact: 'Increases install time, bundle surface, and vulnerability maintenance overhead.',
          recommendedFix: `Verify CLI/runtime/config usage; remove \`${dep}\` if unused.`,
          verificationMethod: 'Run build, lint, and full test suite after removal.'
        })
      }
    }
  }

  // 3. Dead exports & missing test coverage heuristic
  const allCalls = new Set<string>()
  const testedPaths = new Set<string>()
  const testBaseNames = new Set<string>()
  const allImportStems = new Set<string>()
  for (const e of entries) {
    for (const c of e.calls) allCalls.add(c)
    for (const imp of e.imports) {
      allImportStems.add(normalizeImportStem(imp, e.language))
    }
    if (isTestFile(e.filePath)) {
      testBaseNames.add(baseModuleName(e.filePath))
      for (const ref of e.testRefs) {
        testedPaths.add(normalizeImportStem(ref, e.language))
      }
    }
  }

  // 4. Per-file complexity, size, database, route, and testing checks
  const codeFiles = entries.filter(e => ANALYZED_CODE_LANGS.has(e.language))
  const exportSignatures = new Map<string, string[]>()

  for (const e of codeFiles) {
    const testFile = isTestFile(e.filePath)
    if (!testFile && e.complexity >= 45) {
      push({
        findingKey: buildFindingKey('maintainability', 'high-complexity', e.filePath, 'module-complexity'),
        severity: e.complexity >= 100 ? 'high' : 'medium',
        confidence: 'high',
        category: 'maintainability',
        classification: 'confirmed',
        filePath: e.filePath,
        startLine: 1,
        endLine: Math.max(1, e.lineCount),
        title: `High module complexity (estimated ${e.complexity})`,
        evidence: `${e.filePath} spans ${e.lineCount} lines with ~${e.complexity} branching points.`,
        impact: 'Raises defect rate, review cost, and regression risk during edits.',
        recommendedFix: 'Decompose large handlers/functions into cohesive single-responsibility helpers.',
        verificationMethod: 'Add characterization tests before refactoring and confirm complexity drops.'
      })
    }

    if (!testFile && e.lineCount >= 600) {
      push({
        findingKey: buildFindingKey('maintainability', 'oversized-module', e.filePath, 'file-size'),
        severity: 'low',
        confidence: 'high',
        category: 'maintainability',
        classification: 'confirmed',
        filePath: e.filePath,
        startLine: 1,
        endLine: e.lineCount,
        title: `Oversized source file (${e.lineCount} lines)`,
        evidence: `${e.filePath} exceeds 600 lines.`,
        impact: 'Harder to navigate, index, review, and maintain safely.',
        recommendedFix: 'Split domain logic, validation, and I/O layers into focused modules.',
        verificationMethod: 'Confirm imports resolve cleanly and tests pass.'
      })
    }

    // Track duplicate exported symbol clusters (heuristic duplicate logic)
    if (!testFile && e.symbols.length >= 3) {
      const sig = e.symbols
        .slice(0, 6)
        .map(s => s.kind + ':' + s.name.toLowerCase())
        .sort()
        .join('|')
      const list = exportSignatures.get(sig) ?? []
      list.push(e.filePath)
      exportSignatures.set(sig, list)
    }

    // Database query + route checks
    if (!testFile && e.routes.length > 0) {
      const hasDirectTest = matchesTestLink(e.filePath, testedPaths, testBaseNames)
      if (!hasDirectTest) {
        const firstRoute = e.routes[0]
        push({
          findingKey: buildFindingKey('testing', 'untested-route-module', e.filePath, firstRoute.path),
          severity: 'medium',
          confidence: 'medium',
          category: 'testing',
          classification: 'hypothetical',
          filePath: e.filePath,
          startLine: firstRoute.line,
          endLine: firstRoute.line,
          title: `Route module lacks linked test import`,
          evidence: `Defines ${e.routes.length} route(s) (starting at ${firstRoute.method} ${firstRoute.path}) with no static test import.`,
          impact: 'Regressions in validation, status codes, or authorization may go undetected.',
          recommendedFix: 'Add integration tests covering happy path, invalid input, and unauthorized requests.',
          verificationMethod: 'Run `!prix test --integration` and verify via `!prix verify`.'
        })
      }
    }

    // High-signal DB ref without apparent transaction hint on multi-write files
    const writes = e.dbRefs.filter(r => ['insert', 'update', 'delete'].includes(r.operation))
    if (!testFile && writes.length >= 3) {
      const tables = Array.from(new Set(writes.map(w => w.table))).join(', ')
      push({
        findingKey: buildFindingKey('database', 'multi-write-review', e.filePath, tables),
        severity: 'medium',
        confidence: 'medium',
        category: 'database',
        classification: 'hypothetical',
        filePath: e.filePath,
        startLine: writes[0].line,
        endLine: writes[writes.length - 1].line,
        title: `Multiple database writes in module (${writes.length} statements)`,
        evidence: `Writes touch table(s): ${tables}.`,
        impact: 'Partial failures across sequential writes can leave inconsistent state if not transactional.',
        recommendedFix: 'Ensure multi-table writes run inside a single DB transaction (`withTransaction`).',
        verificationMethod: 'Verify atomicity with a rollback/failure injection test.'
      })
    }

    // Performance: repeated DB queries inside module
    if (!testFile && e.dbRefs.length >= 8) {
      push({
        findingKey: buildFindingKey('performance', 'high-query-density', e.filePath, 'db-refs'),
        severity: 'medium',
        confidence: 'medium',
        category: 'performance',
        classification: 'hypothetical',
        filePath: e.filePath,
        startLine: e.dbRefs[0].line,
        endLine: e.dbRefs[e.dbRefs.length - 1].line,
        title: `High database query density (${e.dbRefs.length} references)`,
        evidence: `${e.filePath} contains ${e.dbRefs.length} SQL/table references across ${e.lineCount} lines.`,
        impact: 'Risk of N+1 queries or excessive round-trips under load.',
        recommendedFix: 'Audit query paths for batching, joins, or loop-hoisted fetches.',
        verificationMethod: 'Profile with EXPLAIN ANALYZE and verify query counts per request.'
      })
    }

    // React component render/effect hygiene check (heuristic on indexed complexity)
    if (!testFile && (e.language === 'tsx' || e.language === 'jsx') && e.complexity >= 40) {
      push({
        findingKey: buildFindingKey('react', 'complex-component', e.filePath, 'render-complexity'),
        severity: 'medium',
        confidence: 'low',
        category: 'react',
        classification: 'hypothetical',
        filePath: e.filePath,
        startLine: 1,
        endLine: Math.max(1, e.lineCount),
        title: `Complex UI component (${e.complexity} branches)`,
        evidence: `Component module ${e.filePath} mixes substantial branching logic with rendering.`,
        impact: 'Higher chance of redundant rerenders, stale closures, or hook dependency bugs.',
        recommendedFix: 'Extract stateful logic into custom hooks and memoize expensive derived values.',
        verificationMethod: 'Verify React Profiler render counts and ESLint exhaustive-deps.'
      })
    }

    // Potential unused exported helper (non-route, non-entry)
    if (
      !testFile &&
      !/\/(index|page|layout|route|main|mod|__init__)\.(ts|tsx|js|jsx|py|go|rs|java|kt|cs|rb|php)$/i.test(e.filePath) &&
      e.exports.length > 0 &&
      e.routes.length === 0
    ) {
      const importedAnywhere = matchesAnyImport(e.filePath, allImportStems)
      if (!importedAnywhere) {
        push({
          findingKey: buildFindingKey('quality', 'potentially-unreachable-module', e.filePath, e.exports[0]),
          severity: 'info',
          confidence: 'low',
          category: 'quality',
          classification: 'hypothetical',
          filePath: e.filePath,
          startLine: 1,
          endLine: 1,
          title: `Module has no detected static importers`,
          evidence: `Exports ${e.exports.slice(0, 4).join(', ')} with no matched relative imports in indexed files.`,
          impact: 'May be dead code or a dynamic/external entrypoint.',
          recommendedFix: 'Confirm dynamic/config references before removing.',
          verificationMethod: 'Search repository references and run build + tests.'
        })
      }
    }
  }

  // 5. Duplicate structure detection across modules
  for (const [, paths] of exportSignatures) {
    if (paths.length >= 2) {
      push({
        findingKey: buildFindingKey('quality', 'duplicate-module-structure', paths[0], paths.slice().sort().join('|')),
        severity: 'low',
        confidence: 'low',
        category: 'quality',
        classification: 'hypothetical',
        filePath: paths[0],
        startLine: 1,
        endLine: 1,
        title: `Similar module symbol structure detected`,
        evidence: `Modules share overlapping symbol declarations: ${paths.join(', ')}.`,
        impact: 'Potential duplicated logic that can drift over time.',
        recommendedFix: 'Inspect shared behavior and consider consolidating common utilities.',
        verificationMethod: 'Refactor with passing unit tests on both call sites.'
      })
    }
  }

  // 6. SQL migration consistency checks
  const sqlEntries = entries.filter(e => e.language === 'sql')
  const createdTables = new Map<string, string>()
  for (const e of sqlEntries) {
    for (const ref of e.dbRefs) {
      if (ref.operation === 'ddl') {
        const prev = createdTables.get(ref.table)
        if (prev && prev !== e.filePath) {
          push({
            findingKey: buildFindingKey('database', 'multi-migration-table-ddl', e.filePath, ref.table),
            severity: 'info',
            confidence: 'high',
            category: 'database',
            classification: 'confirmed',
            filePath: e.filePath,
            startLine: ref.line,
            endLine: ref.line,
            title: `Table \`${ref.table}\` modified across multiple migrations`,
            evidence: `Also referenced via DDL in ${prev}.`,
            impact: 'Ensure migrations are additive, ordered, and backward compatible with running deployments.',
            recommendedFix: 'Verify `IF NOT EXISTS` / expand-and-contract safety and test rollback.',
            verificationMethod: 'Apply migrations sequentially on a clean staging database.'
          })
        } else {
          createdTables.set(ref.table, e.filePath)
        }
      }
    }
  }

  // 7. Static security, SQL safety, and reliability signals from indexing
  for (const e of entries) {
    if (!e.securitySignals?.length) continue
    for (const sig of e.securitySignals) {
      push({
        findingKey: buildFindingKey(sig.category, sig.rule, e.filePath, `line-${sig.line}`),
        severity: sig.severity,
        confidence: sig.severity === 'critical' || sig.rule.startsWith('sql-') ? 'high' : 'medium',
        category: sig.category === 'reliability' ? 'maintainability' : sig.category,
        classification: 'confirmed',
        filePath: e.filePath,
        startLine: sig.line,
        endLine: sig.line,
        title: sig.summary,
        evidence: `Detected static pattern \`${sig.rule}\` at ${e.filePath}:${sig.line}.`,
        impact:
          sig.category === 'security'
            ? 'Exposes the application to injection, unauthorized access, or credential leakage.'
            : sig.category === 'database'
              ? 'Risks destructive schema changes or data loss if applied without safeguards.'
              : 'Hides runtime failures and slows incident debugging.',
        recommendedFix:
          sig.rule === 'sql-string-interpolation'
            ? 'Use parameterized queries (`$1, $2` / `?` placeholders) instead of interpolating variables into SQL.'
            : sig.rule === 'sql-missing-rls'
              ? 'Add `ALTER TABLE ... ENABLE ROW LEVEL SECURITY;` and explicit tenant policies.'
              : sig.rule === 'sql-security-definer'
                ? 'Prefer `SECURITY INVOKER` or validate `auth.uid()` explicitly inside a non-exposed schema.'
                : sig.rule === 'hardcoded-secret' || sig.rule === 'docker-secret-env'
                  ? 'Move secrets into environment variables or secret managers and rotate any committed key.'
                  : sig.rule === 'empty-catch-block'
                    ? 'Log structured error context or handle the expected error explicitly.'
                    : sig.rule === 'tls-skip-verify'
                      ? 'Re-enable TLS certificate verification and configure trusted CA certificates instead.'
                      : sig.rule === 'weak-crypto'
                        ? 'Replace MD5/SHA-1 with SHA-256/SHA-512 (or Argon2/bcrypt for passwords).'
                        : sig.rule === 'unsafe-block'
                          ? 'Wrap only the minimal invariant inside `unsafe`, document the safety proof, and prefer safe abstractions.'
                          : sig.rule === 'insecure-deserialization' || sig.rule === 'yaml-unsafe-load'
                            ? 'Use safe parsers (`SafeLoader`, JSON, or schema-validated decoders) instead of untrusted object deserialization.'
                            : sig.rule === 'docker-root-user'
                              ? 'Add a dedicated non-root `USER` instruction in the Dockerfile runtime stage.'
                              : sig.rule === 'docker-latest-tag'
                                ? 'Pin the base image to an explicit version tag or immutable digest.'
                                : sig.rule === 'docker-curl-pipe-sh'
                                  ? 'Download the artifact, verify its SHA-256 checksum, then execute it.'
                                  : sig.rule === 'gha-write-all-perms'
                                    ? 'Replace `permissions: write-all` with least-privilege scoped permissions (e.g. `contents: read`).'
                                    : sig.rule === 'gha-unpinned-action'
                                      ? 'Pin the GitHub Action to a full commit SHA or immutable release tag.'
                                      : sig.rule === 'gha-script-injection'
                                        ? 'Pass untrusted `github.event.*` values through `env:` variables and quote them safely in shell scripts.'
                                        : sig.rule === 'gha-pull-request-target-checkout'
                                          ? 'Do not check out or execute untrusted PR head code inside a `pull_request_target` workflow.'
                                          : 'Replace with a safe, validated alternative before deploying to production.',
        verificationMethod: 'Fix the flagged line, run unit/security tests, and re-run `!prix audit`.'
      })
    }
  }

  // Cap total findings deterministically sorted by severity
  const rank: Record<FindingSeverity, number> = {critical: 4, high: 3, medium: 2, low: 1, info: 0}
  return findings
    .sort((a, b) => rank[b.severity] - rank[a.severity] || a.filePath.localeCompare(b.filePath))
    .slice(0, 100)
}
