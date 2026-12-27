jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

import {extractFileMetadata} from '../intelligence/indexer'
import {analyzeImpact, formatImpactForPrComment} from './impact'
import {compareContracts} from './contracts'
import {reviewSqlMigrations} from './database-review'
import {assessReleaseReadiness, formatReleaseReadinessMarkdown} from './release-readiness'

describe('Phase 4 — Connected Applications', () => {
  test('detects cross-repo impact and redacts private repo details from public PR comments', () => {
    const producer = extractFileMetadata('src/routes/usage.ts', '1', `router.get('/usage', fn)`)
    const consumer = extractFileMetadata('src/components/UsageMeter.tsx', '2', `fetch('/api/usage')`)
    consumer.imports.push('../api/usage')

    const report = analyzeImpact({
      sourceRepo: 'org/public-api',
      sourceIsPrivate: false,
      changedTargets: ['usage'],
      localEntries: [producer],
      linkedRepos: [
        {repoFullName: 'org/secret-frontend', isPrivate: true, approved: true, entries: [consumer]},
        {repoFullName: 'org/unapproved-repo', isPrivate: false, approved: false, entries: [consumer]}
      ]
    })
    expect(report.affectedCrossRepo.length).toBe(1)
    expect(report.redactedPrivateCount).toBe(1)

    const publicComment = formatImpactForPrComment(report, false)
    expect(publicComment).not.toContain('secret-frontend')
    expect(publicComment).not.toContain('UsageMeter.tsx')
    expect(publicComment).toContain('Privacy notice')
  })

  test('detects API contract breaking mismatches and emits rollout plan + tests', () => {
    const report = compareContracts(
      [
        {method: 'POST', path: '/api/billing/checkout', line: 10, filePath: 'src/routes/billing.ts'},
        {method: 'GET', path: '/api/health', line: 5, filePath: 'src/routes/api.ts'}
      ],
      [
        {method: 'GET', path: '/billing/checkout', filePath: 'src/app/checkout/page.tsx', line: 22, declared: true},
        {method: 'GET', path: '/nonexistent', filePath: 'src/app/foo/page.tsx', line: 8},
        {method: 'GET', path: '/health', filePath: 'src/lib/health.ts', line: 3}
      ]
    )
    expect(report.status).toBe('breaking')
    expect(report.matchedRoutes.length).toBe(1)
    expect(report.mismatches.some(m => m.kind === 'method-mismatch')).toBe(true)
    expect(report.mismatches.some(m => m.kind === 'missing-endpoint')).toBe(true)
    expect(report.generatedTests.length).toBe(3)
    expect(report.rolloutPlan.length).toBe(4)
  })

  test('database-aware review catches missing RLS, DROP TABLE, SECURITY DEFINER, and auth.role()', () => {
    const res = reviewSqlMigrations(
      [
        {
          filePath: 'supabase/migrations/099_bad.sql',
          sql: `
            CREATE TABLE public.secrets_box (id uuid PRIMARY KEY);
            CREATE POLICY p ON public.secrets_box USING (auth.role() = 'authenticated');
            CREATE FUNCTION public.boom() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;
            DROP TABLE public.old_logs;
          `
        }
      ],
      {provider: 'supabase', applicationReferencedTables: new Set(['ghost_table'])}
    )
    expect(res.findings.some(f => f.category === 'rls' && f.title.includes('secrets_box'))).toBe(true)
    expect(res.findings.some(f => f.title.includes('auth.role()'))).toBe(true)
    expect(res.findings.some(f => f.title.includes('SECURITY DEFINER'))).toBe(true)
    expect(res.findings.some(f => f.title.includes('DROP TABLE'))).toBe(true)
    expect(res.findings.some(f => f.category === 'schema-drift')).toBe(true)
  })

  test('release readiness distinguishes sandbox vs live and flags blockers/stale evidence', () => {
    const report = assessReleaseReadiness({
      repoFullName: 'owner/api',
      commitSha: '1234567890',
      environment: 'production',
      buildPassed: true,
      testsPassed: true,
      testsSource: 'sandbox',
      contractsStatus: 'breaking',
      evidenceTimestamps: {build: '2020-01-01T00:00:00Z'}
    })
    expect(report.status).toBe('blocked')
    expect(report.blockers.some(b => b.includes('Breaking API contract'))).toBe(true)
    expect(report.manualChecks.some(m => m.includes('sandbox'))).toBe(true)
    expect(report.missingEvidence.some(e => e.includes('stale'))).toBe(true)

    const md = formatReleaseReadinessMarkdown('owner/api', '1234567890', report)
    expect(md).toContain('Release Blockers')
    expect(md).toContain('Manual Checks')
  })
})
