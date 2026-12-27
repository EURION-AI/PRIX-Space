/**
 * Database-Aware Reviews (Phase 4.4 / Roadmap §6.4)
 *
 * Analyzes checked-in SQL migrations (PostgreSQL / Supabase first, with extensible
 * hooks for Prisma / Drizzle / MySQL) and authorized read-only schema metadata.
 * Never executes DDL automatically and never reports a missing index as confirmed
 * without explicit query evidence.
 */

export interface DbReviewFinding {
  severity: 'info' | 'low' | 'medium' | 'high' | 'critical'
  classification: 'confirmed' | 'hypothetical'
  category: 'rls' | 'constraints' | 'migration-safety' | 'schema-drift' | 'index' | 'counter-consistency'
  filePath: string
  line: number
  title: string
  evidence: string
  recommendation: string
}

export interface MigrationInput {
  filePath: string
  sql: string
}

export interface DbReviewResult {
  provider: 'supabase' | 'postgres' | 'prisma' | 'drizzle' | 'mysql'
  tablesCreated: string[]
  findings: DbReviewFinding[]
}

export function reviewSqlMigrations(
  migrations: MigrationInput[],
  options?: {
    provider?: DbReviewResult['provider']
    hasQueryEvidenceForTables?: Set<string>
    applicationReferencedTables?: Set<string>
  }
): DbReviewResult {
  const provider = options?.provider ?? 'supabase'
  const findings: DbReviewFinding[] = []
  const tablesCreated = new Set<string>()
  const rlsEnabled = new Set<string>()
  const revokedTables = new Set<string>()

  for (const m of migrations) {
    const lines = m.sql.split(/\r?\n/)
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const createMatch = line.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      if (createMatch) tablesCreated.add(createMatch[1].toLowerCase())

      const rlsMatch = line.match(/ALTER\s+TABLE\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i)
      if (rlsMatch) rlsEnabled.add(rlsMatch[1].toLowerCase())

      if (/REVOKE\s+ALL\s+ON/i.test(line)) {
        for (const t of tablesCreated) {
          if (m.sql.toLowerCase().includes(t)) revokedTables.add(t)
        }
      }

      if (/\bDROP\s+TABLE\b/i.test(line) && !/--\s*safe-drop/i.test(line)) {
        findings.push({
          severity: 'high',
          classification: 'confirmed',
          category: 'migration-safety',
          filePath: m.filePath,
          line: lineNo,
          title: 'Destructive DROP TABLE detected in migration',
          evidence: line.trim().slice(0, 120),
          recommendation: 'Use expand-and-contract (deprecate column/table in app first, drop in a later release) and verify backups.'
        })
      }

      if (/\bDROP\s+COLUMN\b/i.test(line)) {
        findings.push({
          severity: 'medium',
          classification: 'confirmed',
          category: 'migration-safety',
          filePath: m.filePath,
          line: lineNo,
          title: 'Backward-incompatible DROP COLUMN detected',
          evidence: line.trim().slice(0, 120),
          recommendation: 'Stop reading/writing the column in all deployed versions before dropping it.'
        })
      }

      if (/\bSECURITY\s+DEFINER\b/i.test(line)) {
        findings.push({
          severity: 'high',
          classification: 'confirmed',
          category: 'rls',
          filePath: m.filePath,
          line: lineNo,
          title: 'SECURITY DEFINER function bypasses RLS',
          evidence: line.trim().slice(0, 120),
          recommendation: 'Prefer SECURITY INVOKER. If SECURITY DEFINER is required, keep it in a non-exposed schema and verify auth.uid() checks.'
        })
      }

      if (/\bauth\.role\s*\(\s*\)/i.test(line)) {
        findings.push({
          severity: 'medium',
          classification: 'confirmed',
          category: 'rls',
          filePath: m.filePath,
          line: lineNo,
          title: 'Deprecated auth.role() used in policy',
          evidence: line.trim().slice(0, 120),
          recommendation: 'Replace auth.role() with explicit `TO authenticated` or `TO anon` clauses.'
        })
      }

      if (/CREATE\s+INDEX\b/i.test(line) && !/CONCURRENTLY/i.test(line) && !/IF\s+NOT\s+EXISTS/i.test(line)) {
        findings.push({
          severity: 'info',
          classification: 'hypothetical',
          category: 'migration-safety',
          filePath: m.filePath,
          line: lineNo,
          title: 'Index creation without IF NOT EXISTS / CONCURRENTLY',
          evidence: line.trim().slice(0, 120),
          recommendation: 'On large live tables consider CREATE INDEX CONCURRENTLY (outside a transaction) to avoid write locks.'
        })
      }
    })
  }

  // Supabase/Postgres RLS check on every created table
  if (provider === 'supabase' || provider === 'postgres') {
    for (const table of tablesCreated) {
      if (!rlsEnabled.has(table)) {
        findings.push({
          severity: 'critical',
          classification: 'confirmed',
          category: 'rls',
          filePath: migrations[0]?.filePath || 'migrations/',
          line: 1,
          title: `Table \`${table}\` created without enabling RLS`,
          evidence: `No ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY found in checked-in migrations.`,
          recommendation: `Enable RLS on \`public.${table}\` and either add scoped policies or restrict grants strictly to \`service_role\`.`
        })
      }
    }
  }

  // Query-evidence-gated index recommendation check
  if (options?.hasQueryEvidenceForTables) {
    for (const table of options.hasQueryEvidenceForTables) {
      if (tablesCreated.has(table)) {
        findings.push({
          severity: 'low',
          classification: 'confirmed',
          category: 'index',
          filePath: migrations[0]?.filePath || 'migrations/',
          line: 1,
          title: `Verify supporting indexes for queried table \`${table}\``,
          evidence: `Query evidence references \`${table}\`; confirm FK/filter columns have matching indexes.`,
          recommendation: 'Validate with EXPLAIN ANALYZE on representative staging data.'
        })
      }
    }
  }

  // Schema drift check against application table references
  if (options?.applicationReferencedTables) {
    for (const table of options.applicationReferencedTables) {
      if (!tablesCreated.has(table) && tablesCreated.size > 0) {
        findings.push({
          severity: 'medium',
          classification: 'hypothetical',
          category: 'schema-drift',
          filePath: 'application',
          line: 1,
          title: `Application references table \`${table}\` not declared in checked-in migrations`,
          evidence: `Found static query reference to \`${table}\` without matching CREATE TABLE in provided migrations.`,
          recommendation: 'Confirm the table exists in the authorized schema snapshot or check in its migration.'
        })
      }
    }
  }

  return {
    provider,
    tablesCreated: Array.from(tablesCreated).sort(),
    findings
  }
}
