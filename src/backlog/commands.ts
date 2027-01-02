/**
 * Roadmap §5 Additional Command Backlog Handlers
 *
 * Implements grounded, evidence-backed workflows for:
 *   !prix refactor | optimize | split | rebase | migrate | issue | release
 *   !prix explain  | benchmark | coverage | reproduce | clean | onboarding | checklist
 *
 * Every handler inspects real indexed repository metadata (symbols, imports, routes,
 * DB references, static security signals, test links, complexity, and manifests) while
 * enforcing strict guardrails (no force pushes, characterization tests, explicit approvals).
 */

import type {ParsedCommand} from '../command-parser'
import {authorizeUserRepo, IntelligenceAuthError, verifyCollaboratorWriteAccess} from '../intelligence/auth'
import {getStoredIndexEntries, indexRepository, isTestFile, type IndexedFileEntry} from '../intelligence/indexer'
import {baseModuleName, matchesAnyImport, matchesTestLink, normalizeImportStem} from '../intelligence/paths'

export interface BacklogReport {
  command: string
  title: string
  summary: string
  guardrails: string[]
  items: string[]
  status: 'guidance_ready' | 'approval_required' | 'incomplete'
}

const CODE_LANGS = new Set([
  'typescript', 'tsx', 'javascript', 'jsx', 'python', 'go', 'rust',
  'java', 'kotlin', 'csharp', 'cpp', 'c', 'ruby', 'php', 'swift', 'scala', 'dart'
])

function collectImportSets(entries: IndexedFileEntry[]) {
  const allImportedStems = new Set<string>()
  const testImportedStems = new Set<string>()
  const testBaseNames = new Set<string>()
  const allCalls = new Set<string>()

  for (const e of entries) {
    for (const c of e.calls) allCalls.add(c)
    for (const imp of e.imports) {
      if (imp.startsWith('.') || imp.startsWith('@/') || imp.startsWith('crate::') || imp.startsWith('super::') || e.language === 'go' || e.language === 'python' || e.language === 'java' || e.language === 'kotlin' || e.language === 'csharp') {
        const clean = normalizeImportStem(imp, e.language)
        if (clean) allImportedStems.add(clean)
      }
    }
    if (isTestFile(e.filePath)) {
      testBaseNames.add(baseModuleName(e.filePath))
      for (const ref of e.testRefs) {
        const clean = normalizeImportStem(ref, e.language)
        if (clean) testImportedStems.add(clean)
      }
    }
  }
  return {allImportedStems, testImportedStems, testBaseNames, allCalls}
}

function isFileTested(entry: IndexedFileEntry, testImportedStems: Set<string>, testBaseNames: Set<string>): boolean {
  return matchesTestLink(entry.filePath, testImportedStems, testBaseNames)
}

function isFileImported(entry: IndexedFileEntry, allImportedStems: Set<string>): boolean {
  return matchesAnyImport(entry.filePath, allImportedStems)
}

export function buildBacklogReport(
  command: string,
  args: string[],
  repoFullName: string,
  commitSha: string,
  entries: IndexedFileEntry[],
  changedFiles: string[] = []
): BacklogReport {
  const shortSha = commitSha.slice(0, 8)
  const target = args.filter(a => !a.startsWith('--')).join(' ').trim()
  const prod = entries.filter(e => !isTestFile(e.filePath))
  const codeProd = prod.filter(e => CODE_LANGS.has(e.language))
  const tests = entries.filter(e => isTestFile(e.filePath))
  const migrations = entries.filter(e => e.language === 'sql' || /migrations?\//i.test(e.filePath))
  const routes = prod.flatMap(e => e.routes.map(r => ({...r, filePath: e.filePath})))
  const {allImportedStems, testImportedStems, testBaseNames} = collectImportSets(entries)
  const changedSet = new Set(changedFiles.map(f => f.toLowerCase()))
  const changedEntries = codeProd.filter(e => changedSet.has(e.filePath.toLowerCase()))

  switch (command) {
    case 'refactor': {
      const heavy = [...codeProd]
        .sort((a, b) => b.complexity - a.complexity || b.lineCount - a.lineCount)
        .slice(0, 5)
      return {
        command,
        title: `Refactor Candidates · \`${shortSha}\``,
        summary: `Identified ${heavy.length} highest-complexity source module(s) in \`${repoFullName}\`.`,
        guardrails: ['Run characterization tests before and after refactoring via `!prix verify --full`.'],
        items: heavy.map(
          f =>
            `\`${f.filePath}\` — complexity ~${f.complexity}, ${f.lineCount} lines` +
            (f.routes.length ? `, ${f.routes.length} route(s)` : '') +
            (f.dbRefs.length ? `, ${f.dbRefs.length} DB ref(s)` : '')
        ),
        status: heavy.length ? 'guidance_ready' : 'incomplete'
      }
    }

    case 'optimize': {
      const scored = [...prod]
        .filter(e => e.dbRefs.length > 0 || e.complexity >= 20 || e.lineCount >= 200)
        .map(e => ({
          entry: e,
          score: e.dbRefs.length * 4 + e.complexity + (e.routes.length * 3)
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
      return {
        command,
        title: `Optimization Targets · \`${shortSha}\``,
        summary: scored.length
          ? `Ranked ${scored.length} hotspot(s) by DB density, branching complexity, and route load (benchmark before claiming gains).`
          : 'Requires comparable baseline vs. candidate benchmark evidence before claiming gains.',
        guardrails: ['Measure runtime, repetitions, and variance before adopting any optimization.'],
        items: scored.length
          ? scored.map(({entry: f}) => {
              const parts: string[] = []
              if (f.dbRefs.length) {
                const tables = Array.from(new Set(f.dbRefs.map(r => r.table))).slice(0, 4).join(', ')
                parts.push(`${f.dbRefs.length} DB refs${tables ? ` on \`${tables}\`` : ''}`)
              }
              if (f.complexity > 1) parts.push(`complexity ~${f.complexity}`)
              if (f.routes.length) parts.push(`${f.routes.length} route(s)`)
              return `\`${f.filePath}\` (${f.lineCount}L) — ${parts.join(', ')}`
            })
          : ['No high-density DB or complex modules found in indexed files; specify a target path or query.'],
        status: 'incomplete'
      }
    }

    case 'split': {
      const hasPrDiff = changedSet.size > 0
      const pool = changedEntries.length ? changedEntries : [...codeProd].sort((a, b) => b.lineCount - a.lineCount).slice(0, 12)
      const changedMigrations = migrations.filter(f => changedSet.has(f.filePath.toLowerCase()))
      const schemaEntries = hasPrDiff ? changedMigrations : migrations
      const schemaFiles = schemaEntries
        .slice(0, 4)
        .map(f => `\`${f.filePath}\``)
      const uiCandidates = pool.filter(f => f.language === 'tsx' || f.language === 'jsx' || /component|page|ui/i.test(f.filePath))
      const uiSet = new Set(uiCandidates.map(f => f.filePath))
      const uiFiles = uiCandidates.slice(0, 4).map(f => `\`${f.filePath}\``)
      const backendCandidates = pool
        .filter(f => !uiSet.has(f.filePath))
        .sort((a, b) => Number(b.routes.length > 0) - Number(a.routes.length) || b.lineCount - a.lineCount)
      const backendFiles = backendCandidates
        .slice(0, 10)
        .map(f => `\`${f.filePath}\``)
      const changedTests = tests.filter(f => changedSet.has(f.filePath.toLowerCase()))
      const testEntries = hasPrDiff ? changedTests : tests
      const testFiles = testEntries.slice(0, 4).map(f => `\`${f.filePath}\``)
      const items = [
        schemaFiles.length ? `1. **Schema & migrations:** ${schemaFiles.join(', ')}${schemaEntries.length > 4 ? ` (+${schemaEntries.length - 4} more)` : ''}` : '1. **Schema & types:** Keep additive migrations/types in PR #1.',
        backendFiles.length ? `2. **Backend logic & API:** ${backendFiles.join(', ')}${backendCandidates.length > 10 ? ` (+${backendCandidates.length - 10} more)` : ''}` : '2. **Backend handlers:** Separate route/service logic from UI changes.',
        uiFiles.length ? `3. **Frontend UI:** ${uiFiles.join(', ')}${uiCandidates.length > 4 ? ` (+${uiCandidates.length - 4} more)` : ''}` : '',
        testFiles.length ? `${uiFiles.length ? 4 : 3}. **Verification tests:** ${testFiles.join(', ')}${testEntries.length > 4 ? ` (+${testEntries.length - 4} more)` : ''}` : ''
      ].filter(Boolean)
      const uniqueListedCount = new Set([
        ...schemaFiles,
        ...backendFiles,
        ...uiFiles,
        ...testFiles
      ]).size
      const displayCount = hasPrDiff
        ? Math.max(uniqueListedCount, changedSet.size)
        : Math.max(uniqueListedCount, entries.length)
      return {
        command,
        title: `PR Split Plan · \`${shortSha}\``,
        summary: `Suggested layered PR breakdown across ${displayCount} ${hasPrDiff ? 'changed ' : 'indexed '}file(s) while leaving your original branch untouched.`,
        guardrails: ['Never delete or overwrite the original branch.', 'Order PRs: schema → backend → frontend → tests/cleanup.'],
        items,
        status: 'guidance_ready'
      }
    }

    case 'rebase': {
      const conflictRisk = [...codeProd]
        .filter(e => changedSet.size === 0 || changedSet.has(e.filePath.toLowerCase()))
        .sort((a, b) => b.complexity - a.complexity)
        .slice(0, 3)
      return {
        command,
        title: `Safe Rebase Proposal · \`${shortSha}\``,
        summary: `Prepare an updated helper branch against latest base for \`${repoFullName}\` without force-pushing.`,
        guardrails: ['Create a separate `prix/rebase-*` branch; never force-push the user branch.'],
        items: [
          'Run `!prix merge --new-pr` to generate a conflict-free helper PR automatically.',
          ...conflictRisk.map(f => `Watch high-churn module \`${f.filePath}\` (~${f.complexity} complexity, ${f.lineCount}L).`),
          'Re-run `!prix verify --full` on the helper branch before merging.'
        ],
        status: 'guidance_ready'
      }
    }

    case 'migrate': {
      const tables = Array.from(new Set(entries.flatMap(e => e.dbRefs.map(r => r.table)))).slice(0, 8)
      const pkg = entries.find(e => e.filePath.endsWith('package.json'))
      return {
        command,
        title: `Migration & Upgrade Plan · \`${shortSha}\``,
        summary: `Expand-and-contract checklist grounded on ${migrations.length} migration file(s) and ${tables.length} referenced table(s).`,
        guardrails: ['Keep migrations additive.', 'Document rollback owner & recovery SQL before applying.'],
        items: [
          migrations.length
            ? `Existing migrations: ${migrations.slice(0, 5).map(m => `\`${m.filePath}\``).join(', ')}`
            : 'No SQL migration files indexed yet.',
          tables.length ? `Tables touched across codebase: ${tables.map(t => `\`${t}\``).join(', ')}` : '',
          pkg ? `Manifest dependencies tracked in \`${pkg.filePath}\` (${pkg.dependencies.length} package(s)).` : '',
          'Rollout order: additive schema → staging verify → backward-compatible app deploy → cleanup.'
        ].filter(Boolean),
        status: 'approval_required'
      }
    }

    case 'issue': {
      const signals = entries.flatMap(e => (e.securitySignals || []).map(s => ({filePath: e.filePath, ...s})))
      const top = signals.sort((a, b) => (a.severity === 'critical' ? -1 : b.severity === 'critical' ? 1 : 0)).slice(0, 5)
      return {
        command,
        title: `Issue Creation Preview · \`${shortSha}\``,
        summary: 'Issue creation requires explicit confirmation and deduplication by finding ID.',
        guardrails: ['Use Dashboard → Intelligence → Findings → Create Issue to preview and confirm.'],
        items: [
          target ? `Requested topic: ${target}` : '',
          ...top.map(s => `Proposed [${s.severity}] \`${s.filePath}:${s.line}\` — ${s.summary}`),
          !target && !top.length ? 'Run `!prix audit --full` first to populate confirmed findings for issue creation.' : ''
        ].filter(Boolean),
        status: 'approval_required'
      }
    }

    case 'release': {
      const pkg = entries.find(e => e.filePath.endsWith('package.json'))
      return {
        command,
        title: `Release Draft · \`${shortSha}\``,
        summary: `Pre-release snapshot for \`${repoFullName}\` (${routes.length} route(s), ${migrations.length} migration(s), ${tests.length} test file(s)).`,
        guardrails: ['Run `!prix readiness --release --prod` first.', 'Never auto-publish releases.'],
        items: [
          'Generate draft changelog via `!prix docs --changelog`.',
          migrations.length ? `Verify ${migrations.length} migration(s) in staging before deploy: ${migrations.slice(0, 3).map(m => `\`${m.filePath}\``).join(', ')}` : 'No database migrations detected in index.',
          pkg ? `Check version bump & scripts in \`${pkg.filePath}\`.` : '',
          routes.length ? `Smoke-test ${routes.length} indexed API route(s) post-deploy.` : ''
        ].filter(Boolean),
        status: 'approval_required'
      }
    }

    case 'explain': {
      let hit: IndexedFileEntry | undefined
      if (target) {
        const lower = target.toLowerCase()
        hit =
          entries.find(e => e.filePath.toLowerCase() === lower) ||
          entries.find(e => e.filePath.toLowerCase().includes(lower)) ||
          entries.find(e => e.exports.some(ex => ex.toLowerCase().includes(lower))) ||
          entries.find(e => e.symbols.some(s => s.name.toLowerCase().includes(lower)))
      } else {
        // Default to the PR's changed source file, else highest-complexity source file — never YAML/config!
        hit =
          [...changedEntries].sort((a, b) => b.complexity - a.complexity || b.lineCount - a.lineCount)[0] ||
          [...codeProd].sort((a, b) => b.complexity - a.complexity || b.lineCount - a.lineCount)[0] ||
          prod[0] ||
          entries[0]
      }
      const tested = hit ? isFileTested(hit, testImportedStems, testBaseNames) : false
      return {
        command,
        title: `Code Explanation · \`${shortSha}\``,
        summary: hit
          ? `Explaining \`${hit.filePath}\` (${hit.language}, lines 1–${hit.lineCount}, complexity ~${hit.complexity}).`
          : 'No matching indexed file found.',
        guardrails: ['References are pinned to the exact indexed commit SHA.'],
        items: hit
          ? [
              `Symbols (${hit.symbols.length}): ${hit.symbols.slice(0, 10).map(s => `\`${s.name}\` (${s.kind}, L${s.line})`).join(', ') || 'none'}`,
              `Exports (${hit.exports.length}): ${hit.exports.slice(0, 10).map(x => `\`${x}\``).join(', ') || 'none'}`,
              `Imports (${hit.imports.length}): ${hit.imports.slice(0, 10).map(x => `\`${x}\``).join(', ') || 'none'}`,
              `Routes (${hit.routes.length}): ${hit.routes.slice(0, 8).map(r => `\`${r.method} ${r.path}\``).join(', ') || 'none'}`,
              hit.dbRefs.length ? `DB refs: ${Array.from(new Set(hit.dbRefs.map(d => `\`${d.table}\` (${d.operation})`))).slice(0, 8).join(', ')}` : '',
              `Linked test file: ${tested ? 'yes' : 'none detected'}`
            ].filter(Boolean)
          : ['Provide a filename or symbol name after `!prix explain`.'],
        status: hit ? 'guidance_ready' : 'incomplete'
      }
    }

    case 'benchmark': {
      const targets = [...prod]
        .filter(e => e.dbRefs.length > 0 || e.routes.length > 0 || e.complexity >= 20)
        .sort((a, b) => b.dbRefs.length * 3 + b.complexity - (a.dbRefs.length * 3 + a.complexity))
        .slice(0, 4)
      return {
        command,
        title: `Benchmark Protocol · \`${shortSha}\``,
        summary: 'No benchmark runner results recorded yet; distinguish missing measurements from zero.',
        guardrails: ['Record runtime environment, warmup/repetitions, median, p95, and variance.'],
        items: [
          'Execute comparable baseline and candidate runs on identical hardware before comparing.',
          ...targets.map(f => `Candidate: \`${f.filePath}\` (${f.routes.length} route(s), ${f.dbRefs.length} DB ref(s), complexity ~${f.complexity})`)
        ],
        status: 'incomplete'
      }
    }

    case 'coverage': {
      const untested = codeProd
        .filter(e => !isFileTested(e, testImportedStems, testBaseNames))
        .sort((a, b) => (b.routes.length * 10 + b.dbRefs.length * 3 + b.complexity) - (a.routes.length * 10 + a.dbRefs.length * 3 + a.complexity))
      const testedCount = codeProd.length - untested.length
      const pct = codeProd.length ? Math.round((testedCount / codeProd.length) * 100) : 0
      return {
        command,
        title: `Coverage Gap Summary · \`${shortSha}\``,
        summary: `Indexed ${codeProd.length} source file(s) and ${tests.length} test file(s) (${testedCount}/${codeProd.length}, ~${pct}% have a linked test file). Missing line-coverage reports are distinct from 0%.`,
        guardrails: ['Enable `verification.coverage: true` in `.prix.yml` and run `!prix verify --full` for measured line coverage.'],
        items: [
          ...untested.slice(0, 8).map(
            f =>
              `Untested: \`${f.filePath}\` (complexity ~${f.complexity}` +
              (f.routes.length ? `, ${f.routes.length} route(s)` : '') +
              (f.dbRefs.length ? `, ${f.dbRefs.length} DB ref(s)` : '') +
              ')'
          ),
          untested.length > 8 ? `…and ${untested.length - 8} more source file(s) without linked tests.` : '',
          !untested.length && codeProd.length ? 'All indexed source files have at least one linked test file.' : ''
        ].filter(Boolean),
        status: 'incomplete'
      }
    }

    case 'reproduce': {
      const sig = entries.flatMap(e => (e.securitySignals || []).map(s => ({filePath: e.filePath, ...s})))[0]
      const focus = target || (sig ? `${sig.filePath}:${sig.line} (${sig.summary})` : changedEntries[0]?.filePath || codeProd[0]?.filePath || '')
      return {
        command,
        title: `Reproduction Workflow · \`${shortSha}\``,
        summary: 'Generate a minimal regression test that fails on baseline before patching.',
        guardrails: ['Use `!prix test --edge-cases` then replay with `!prix verify --full --test COMMENT_ID`.'],
        items: [
          focus ? `Target: \`${focus}\`` : 'Reference the specific bug or finding to reproduce.',
          tests.length ? `Follow existing test style from \`${tests[0].filePath}\`.` : 'Add a minimal test file matching your project test runner.'
        ],
        status: 'guidance_ready'
      }
    }

    case 'clean': {
      const unimported = codeProd.filter(
        f =>
          !f.routes.length &&
          !/(^|\/)(index|server|main|app|cli|page|layout|route)\.[cm]?[jt]sx?$/i.test(f.filePath) &&
          !isFileImported(f, allImportedStems)
      )
      const emptyCatchFiles = entries
        .filter(e => e.securitySignals?.some(s => s.rule === 'empty-catch-block'))
        .map(e => `\`${e.filePath}\` (contains empty catch block)`)
      const candidates = [
        ...unimported.slice(0, 6).map(
          f =>
            `Unimported module: \`${f.filePath}\` (${f.lineCount}L` +
            (f.exports.length ? `, exports: ${f.exports.slice(0, 3).join(', ')}` : '') +
            ')'
        ),
        ...emptyCatchFiles.slice(0, 4)
      ]
      return {
        command,
        title: `Cleanup Review · \`${shortSha}\``,
        summary: candidates.length
          ? `Found ${candidates.length} conservative cleanup candidate(s) (verify dynamic imports before deleting).`
          : `All ${codeProd.length} indexed source module(s) appear statically referenced or serve as entrypoints.`,
        guardrails: ['Verify dynamic `import()`, reflection, and external entrypoints before removing any file.'],
        items: candidates.length
          ? candidates
          : [`Checked ${codeProd.length} production file(s) and ${tests.length} test file(s); no obvious unreferenced modules found.`],
        status: 'guidance_ready'
      }
    }

    case 'onboarding': {
      const langs = Array.from(new Set(entries.map(e => e.language)))
      const entrypoints = prod.filter(e => /(^|\/)(server|main|index|app)\.[cm]?[jt]sx?$/i.test(e.filePath)).slice(0, 4)
      const topDirs = Array.from(new Set(entries.map(e => e.filePath.split('/')[0]).filter(Boolean))).slice(0, 8)
      return {
        command,
        title: `Contributor Onboarding Guide · \`${shortSha}\``,
        summary: `Repository has ${entries.length} indexed files across ${langs.join(', ') || 'unknown languages'}.`,
        guardrails: ['Validate setup commands in a clean environment before merging into README.md.'],
        items: [
          topDirs.length ? `Top-level layout: ${topDirs.map(d => `\`${d}\``).join(', ')}` : '',
          entrypoints.length ? `Entrypoints: ${entrypoints.map(e => `\`${e.filePath}\``).join(', ')}` : '',
          routes.length ? `API surface: ${routes.length} indexed route(s) (first: \`${routes[0].method} ${routes[0].path}\`).` : '',
          entries.some(e => e.filePath.endsWith('package.json')) ? 'Node.js: `npm ci && npm test`' : '',
          entries.some(e => e.filePath.endsWith('requirements.txt')) ? 'Python: `pip install -r requirements.txt && pytest`' : '',
          entries.some(e => e.filePath.endsWith('go.mod')) ? 'Go: `go test ./...`' : '',
          entries.some(e => e.filePath.endsWith('Cargo.toml')) ? 'Rust: `cargo test`' : '',
          entries.some(e => e.filePath.endsWith('pom.xml')) ? 'Java (Maven): `mvn test`' : '',
          entries.some(e => e.filePath.endsWith('build.gradle') || e.filePath.endsWith('build.gradle.kts')) ? 'Java/Kotlin (Gradle): `./gradlew test`' : '',
          entries.some(e => e.filePath.endsWith('.csproj')) ? '.NET: `dotnet test`' : '',
          entries.some(e => e.filePath.endsWith('Gemfile')) ? 'Ruby: `bundle exec rspec` or `bundle exec rake test`' : '',
          entries.some(e => e.filePath.endsWith('composer.json')) ? 'PHP: `composer install && vendor/bin/phpunit`' : '',
          entries.some(e => /(?:^|\/)\.env\.(?:example|sample|template)$/i.test(e.filePath))
            ? 'Copy `.env.example` to local env without committing secrets.'
            : ''
        ].filter(Boolean),
        status: 'guidance_ready'
      }
    }

    case 'checklist':
    default: {
      const hasApi = routes.length > 0
      const hasUi = prod.some(e => e.language === 'tsx' || e.language === 'jsx')
      const hasSql = migrations.length > 0
      const hasAuth = prod.some(e => /auth|session|login|jwt|rbac/i.test(e.filePath))
      return {
        command,
        title: `Manual QA Checklist · \`${shortSha}\``,
        summary: `Generated targeted manual verification items for \`${repoFullName}\`.`,
        guardrails: ['Record environment assumptions and expected outcomes for each check.'],
        items: [
          hasApi ? `[ ] Smoke-test ${routes.length} API route(s) (starting with \`${routes[0].method} ${routes[0].path}\`) for 401/403 and validation errors.` : '',
          hasAuth ? '[ ] Verify login, session persistence, logout, and unauthorized access paths.' : '',
          hasUi ? '[ ] UI handles loading, empty, error, retry, and full browser refresh.' : '',
          hasSql ? `[ ] Verify ${migrations.length} migration(s) preserve existing rows, enforce RLS, and roll back cleanly.` : '',
          '[ ] Critical happy path and boundary inputs pass on staging.'
        ].filter(Boolean),
        status: 'guidance_ready'
      }
    }
  }
}

export async function handleBacklogCommand(context: any, parsed: ParsedCommand): Promise<void> {
  const {repository, issue, comment} = context.payload
  const repo = context.repo()
  const issueNumber: number = issue.number
  const reply = (body: string) =>
    context.octokit.issues.createComment({...repo, issue_number: issueNumber, body})

  try {
    const ctx = await authorizeUserRepo(
      Number(repository.owner?.id || 0),
      repository.full_name,
      Number(repository.id)
    )
    const hasWrite = await verifyCollaboratorWriteAccess(
      ctx.api,
      ctx.owner,
      ctx.repo,
      comment.user?.login || '',
      Number(comment.user?.id || 0)
    )
    if (!hasWrite) {
      await reply('Write, maintain, or admin permission is required for this PRIX command.')
      return
    }
    const isPR = Boolean(issue.pull_request)
    let effectiveCtx = ctx
    let changedFiles: string[] = []
    if (isPR) {
      try {
        if (context.octokit?.pulls?.get) {
          const {data: pr} = await context.octokit.pulls.get({...repo, pull_number: issueNumber})
          if (typeof pr?.head?.sha === 'string' && pr.head.sha.length >= 7) {
            effectiveCtx = {...ctx, commitSha: pr.head.sha}
          }
        }
      } catch {
        // fall back to default branch SHA
      }
      try {
        const filesRes = await context.octokit.pulls.listFiles({...repo, pull_number: issueNumber, per_page: 100})
        changedFiles = (filesRes.data || []).map((f: any) => String(f.filename || '')).filter(Boolean)
      } catch {
        changedFiles = []
      }
    }
    let stored = await getStoredIndexEntries(effectiveCtx.installationId, effectiveCtx.repositoryId, effectiveCtx.commitSha)
    if (!stored.entries.length) {
      const built = await indexRepository(effectiveCtx, {updateState: !isPR || effectiveCtx.commitSha === ctx.commitSha})
      stored = {commitSha: built.commitSha, entries: built.entries, state: null}
    }
    const report = buildBacklogReport(
      parsed.command || 'checklist',
      parsed.args,
      effectiveCtx.repoFullName,
      effectiveCtx.commitSha,
      stored.entries,
      changedFiles
    )
    await reply(
      [
        `## PRIX ${report.title}`,
        `**Status:** \`${report.status}\``,
        '',
        report.summary,
        '',
        '### Details',
        ...(report.items.length ? report.items.map(i => `- ${i}`) : ['_None._']),
        '',
        '### Guardrails',
        ...report.guardrails.map(g => `- ${g}`)
      ].join('\n')
    )
  } catch (err: any) {
    if (err instanceof IntelligenceAuthError) {
      await reply(err.message).catch(() => {})
      return
    }
    await reply('PRIX could not complete this command.').catch(() => {})
  }
}
