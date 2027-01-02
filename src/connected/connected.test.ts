jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

import {extractFileMetadata} from '../intelligence/indexer'
import {analyzeImpact, formatImpactForPrComment} from './impact'
import {
  compareContracts,
  extractImpactTargetsFromPrFiles,
  extractRouteResponseChangesFromPatches
} from './contracts'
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

  test('extractImpactTargetsFromPrFiles prioritizes routes/tables over imports and decoy helpers', () => {
    const targets = extractImpactTargetsFromPrFiles([
      {
        filename: 'go_r3/receipt_format.go',
        patch: '+package receipt\n+import "fmt"\n+func formatSection01() {}\n+func formatSection02() {}\n+func formatSection03() {}\n+func formatSection04() {}\n+func formatSection05() {}\n+func formatSection06() {}\n+func formatSection07() {}\n+func formatSection08() {}\n+func formatSection09() {}'
      },
      {
        filename: 'services/r3_signature_gate.py',
        patch: '+from __future__ import annotations\n+import typing\n+def compute_payload_digest(): pass'
      },
      {
        filename: 'src/routes/api.js',
        patch: "-app.get('/products', listProducts)\n+app.get('/catalog/products', listProducts)"
      },
      {
        filename: 'supabase/migrations/002.sql',
        patch: '+CREATE TABLE r3_settlement_batches (id uuid);'
      }
    ])
    expect(targets.slice(0, 3)).toEqual(expect.arrayContaining(['products', 'catalog', 'api']))
    expect(targets.slice(0, 4)).toContain('r3_settlement_batches')
    expect(targets).not.toContain('__future__')
    expect(targets).not.toContain('future')
    expect(targets).not.toContain('typing')
    expect(targets).not.toContain('fmt')
    expect(targets).not.toContain('formatsection01')
  })

  test('analyzeImpact reports all matching routes in a consumer file rather than stopping at /health', () => {
    const consumer = extractFileMetadata('src/client.js', '2', '// consumer routes')
    consumer.routes = [
      {method: 'GET', path: '/api/health', line: 1},
      {method: 'GET', path: '/api/products', line: 2},
      {method: 'POST', path: '/api/orders/:id/cancel', line: 3}
    ]
    const report = analyzeImpact({
      sourceRepo: 'org/api',
      sourceIsPrivate: false,
      changedTargets: ['health', 'products', 'orders'],
      localEntries: [],
      linkedRepos: [{repoFullName: 'org/web', isPrivate: false, approved: true, entries: [consumer]}]
    })
    expect(report.affectedCrossRepo).toHaveLength(1)
    expect(report.affectedCrossRepo[0].reason).toContain('/health')
    expect(report.affectedCrossRepo[0].reason).toContain('/products')
    expect(report.affectedCrossRepo[0].reason).toContain('/orders')
  })

  test('extractImpactTargetsFromPrFiles strips SQL comments, ignores renderline01..14, and prioritizes modified routes', () => {
    const targets = extractImpactTargetsFromPrFiles([
      {
        filename: 'go_r4/render.go',
        status: 'added',
        patch: Array.from({length: 14}, (_, i) => `+func renderLine${String(i + 1).padStart(2, '0')}() {}`).join('\n')
      },
      {
        filename: 'supabase/migrations/20261231_r4.sql',
        status: 'added',
        patch: '+-- Created table without RLS enabled\n+/* drop table legacy_note */\n+CREATE TABLE public.r4_payouts (id uuid);'
      },
      {
        filename: 'src/routes/api.js',
        status: 'modified',
        patch: "-router.post('/orders/:id/cancel', () => send(200, { order }))\n+router.post('/orders/:id/cancel', () => send(202, { canceledOrder }))"
      }
    ], 10)
    expect(targets.slice(0, 3)).toEqual(expect.arrayContaining(['orders', 'cancel']))
    expect(targets).not.toContain('without')
    expect(targets).not.toContain('legacy_note')
    expect(targets).not.toContain('renderline01')
    expect(targets).not.toContain('renderline14')
  })

  test('extractRouteResponseChangesFromPatches catches status code and response key renames', () => {
    const changes = extractRouteResponseChangesFromPatches([
      {
        filename: 'src/routes/api.js',
        patch: [
          '@@ -100,4 +100,4 @@',
          " router.post('/orders/:id/cancel', async () => {",
          '-  return send(200, { order: result });',
          '+  return send(202, { canceledOrder: result });',
          ' });'
        ].join('\n')
      }
    ])
    expect(changes).toHaveLength(2)
    expect(changes.some(c => c.detail.includes('200') && c.detail.includes('202'))).toBe(true)
    expect(changes.some(c => c.detail.includes('`order`') && c.detail.includes('canceledOrder'))).toBe(true)
  })

  test('extractRouteResponseChangesFromPatches attributes mid-handler hunks accurately via indexedRoutes and handles ternary statuses + undefined keys', () => {
    const indexedRoutes = [
      {method: 'POST', path: '/auth/login', line: 40, filePath: 'src/routes/api.js'},
      {method: 'POST', path: '/billing/subscribe', line: 150, filePath: 'src/routes/api.js'}
    ]
    const changes = extractRouteResponseChangesFromPatches(
      [
        {
          filename: 'src/routes/api.js',
          patch: [
            "@@ -42,3 +42,3 @@ router.post('/auth/login', async () => {",
            '   const ok = true;',
            '@@ -155,4 +155,4 @@',
            '-  return send(result.duplicate ? 200 : 201, { subscription, duplicate: result.duplicate });',
            '+  return send(200, { activeSubscription: subscription, duplicate: undefined });'
          ].join('\n')
        }
      ],
      indexedRoutes
    )
    expect(changes.every(c => c.route === '/billing/subscribe')).toBe(true)
    expect(changes.some(c => c.detail.includes('200/201') && c.detail.includes('`200`'))).toBe(true)
    expect(changes.some(c => c.detail.includes('`subscription`') && c.detail.includes('activeSubscription'))).toBe(true)
    expect(changes.some(c => c.detail.includes('`duplicate`') && c.detail.includes('undefined'))).toBe(true)
  })

  test('compareContracts flags request payload key mismatch and impact filters Go func keyword', () => {
    const report = compareContracts(
      [{method: 'POST', path: '/billing/subscribe', line: 10, filePath: 'src/routes/api.js'}],
      [{method: 'POST', path: '/billing/subscribe', line: 20, filePath: 'src/client.js', bodyKeys: ['planTier']}],
      new Map([['POST /billing/subscribe', ['plan']]])
    )
    expect(report.status).toBe('breaking')
    expect(report.mismatches[0].detail).toContain('planTier')
    expect(report.mismatches[0].detail).toContain('plan')

    const targets = extractImpactTargetsFromPrFiles([
      {filename: 'go/cache.go', status: 'added', patch: '+type Handler func(string) error\n+func buildCache() {}'}
    ])
    expect(targets).not.toContain('func')
  })

  test('extractFileMetadata persists route bodyKeys and ignores double-dollar SQL placeholders', () => {
    const producerCode = [
      "router.post('/billing/subscribe', async (req, res) => {",
      '  const { plan, coupon } = req.body',
      '  const email = req.body.email',
      '  const q = `SELECT * FROM plans WHERE code = $1 LIMIT $${params.length}`',
      '  return res.status(201).json({ subscription: plan, email })',
      '})',
      "router.get('/health', (req, res) => res.json({ ok: true }))"
    ].join('\n')
    const meta = extractFileMetadata('src/routes/billing.ts', 'abc', producerCode)
    const subRoute = meta.routes.find(r => r.path === '/billing/subscribe')
    expect(subRoute?.bodyKeys).toEqual(expect.arrayContaining(['plan', 'coupon', 'email']))
    expect(meta.routes.find(r => r.path === '/health')?.bodyKeys).toBeUndefined()
    expect(meta.securitySignals?.some(s => s.rule === 'sql-string-interpolation')).toBeFalsy()
  })
})
