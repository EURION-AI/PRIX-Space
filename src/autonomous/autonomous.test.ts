jest.mock('../mount', () => ({
  createInstallationOctokit: jest.fn(),
  createAppOctokit: jest.fn()
}))

import {extractFileMetadata} from '../intelligence/indexer'
import {hashPlan, shouldStopHealLoop, traceFeatureCompleteness} from './workflows'

describe('Phase 5 — Autonomous Development', () => {
  test('plan hash changes whenever scope or revision changes', () => {
    const base = {
      kind: 'implement' as const,
      baseSha: 'aaa',
      targetRef: 'issue:1',
      summary: 'Add toggle',
      acceptanceCriteria: ['Saves preference'],
      affectedFiles: ['src/a.ts'],
      estimatedCostUsd: 0.3,
      maxIterations: 3,
      maxFiles: 5,
      maxPatchBytes: 24000,
      verificationSteps: ['test']
    }
    expect(hashPlan(base)).toBe(hashPlan({...base}))
    expect(hashPlan(base)).not.toBe(hashPlan({...base, baseSha: 'bbb'}))
    expect(hashPlan(base)).not.toBe(hashPlan({...base, affectedFiles: ['src/b.ts']}))
  })

  test('self-heal loop halts on revoked access, stale SHA, budget cap, max iterations, and duplicate failure', () => {
    const ok = {
      iterationsUsed: 1, maxIterations: 3, costUsedUsd: 0.1, maxCostUsd: 0.5,
      failureSignatures: ['err-a'], currentFailureSignature: 'err-b',
      baseSha: 'sha1', latestBaseSha: 'sha1', accessValid: true
    }
    expect(shouldStopHealLoop(ok).stop).toBe(false)
    expect(shouldStopHealLoop({...ok, accessValid: false}).stop).toBe(true)
    expect(shouldStopHealLoop({...ok, latestBaseSha: 'sha2'}).stop).toBe(true)
    expect(shouldStopHealLoop({...ok, costUsedUsd: 0.5}).stop).toBe(true)
    expect(shouldStopHealLoop({...ok, iterationsUsed: 3}).stop).toBe(true)
    expect(shouldStopHealLoop({...ok, currentFailureSignature: 'err-a'}).stop).toBe(true)
  })

  test('completeness tracer connects UI -> route -> DB and ignores mock/test files', () => {
    const ui = extractFileMetadata('src/components/BillingToggle.tsx', '1', `export function BillingToggle() {}`)
    const route = extractFileMetadata('src/routes/billing.ts', '2', `router.post('/billing/toggle', fn)`)
    const dbFile = extractFileMetadata('src/billing/store.ts', '3', `db.query('UPDATE billing_prefs SET enabled=true')`)
    const mockFile = extractFileMetadata('src/mocks/billing.ts', '4', `export function billingMock() {}`)

    expect(traceFeatureCompleteness('billing toggle', [ui, route, dbFile]).status).toBe('demonstrated')
    expect(traceFeatureCompleteness('billing toggle', [ui]).status).toBe('partially_demonstrated')
    expect(traceFeatureCompleteness('billing toggle', [mockFile]).status).toBe('missing')
  })
})
