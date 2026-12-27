/**
 * Release-Level Readiness Assessment (Phase 4.5 / Roadmap §6.5)
 *
 * Extends PR-level `!prix readiness` with an explicit release-level mode that
 * aggregates evidence across build/tests, auth, billing sandbox, database migrations,
 * API contracts, env vars, reliability, and operations.
 * Clearly distinguishes sandbox evidence from live production evidence and flags stale timestamps.
 */

export interface ReleaseEvidenceInput {
  repoFullName: string
  commitSha: string
  environment: 'preview' | 'staging' | 'production'
  buildPassed?: boolean | null
  testsPassed?: boolean | null
  testsSource?: 'sandbox' | 'live' | null
  authFlowVerified?: boolean | null
  billingSandboxVerified?: boolean | null
  migrationsApplied?: boolean | null
  contractsStatus?: 'compatible' | 'breaking' | 'warning' | 'incomplete' | null
  envConfigured?: boolean | null
  rollbackPlanDocumented?: boolean | null
  evidenceTimestamps?: Record<string, string>
  maxAgeHours?: number
}

export interface ReleaseReadinessReport {
  status: 'ready' | 'blocked' | 'incomplete'
  environment: 'preview' | 'staging' | 'production'
  blockers: string[]
  followUps: string[]
  manualChecks: string[]
  missingEvidence: string[]
  evidenceTimestamps: Record<string, string>
}

export function assessReleaseReadiness(input: ReleaseEvidenceInput, nowMs = Date.now()): ReleaseReadinessReport {
  const blockers: string[] = []
  const followUps: string[] = []
  const manualChecks: string[] = []
  const missingEvidence: string[] = []
  const maxAgeHours = input.maxAgeHours ?? 24
  const maxAgeMs = maxAgeHours * 3_600_000
  const ts = input.evidenceTimestamps ?? {}

  const isStale = (key: string) => {
    const val = ts[key]
    if (!val) return false
    const parsed = Date.parse(val)
    return !Number.isFinite(parsed) || nowMs - parsed > maxAgeMs
  }

  if (input.buildPassed === false) blockers.push('Build failed on candidate commit.')
  else if (input.buildPassed !== true) missingEvidence.push('Build verification result missing.')
  else if (isStale('build')) missingEvidence.push(`Build evidence is stale (>${maxAgeHours}h).`)

  if (input.testsPassed === false) blockers.push('Automated tests failed.')
  else if (input.testsPassed !== true) missingEvidence.push('Test suite result missing.')
  else {
    if (isStale('tests')) missingEvidence.push(`Test evidence is stale (>${maxAgeHours}h).`)
    if (input.testsSource === 'sandbox' && input.environment === 'production') {
      manualChecks.push('Test evidence is from sandbox/simulated providers; validate live production smoke tests before rollout.')
    }
  }

  if (input.contractsStatus === 'breaking') blockers.push('Breaking API contract mismatch detected between producer and consumer.')
  else if (input.contractsStatus === 'warning') followUps.push('Review non-breaking API contract warnings.')
  else if (!input.contractsStatus || input.contractsStatus === 'incomplete') missingEvidence.push('Cross-repo API contract check missing.')
  else if (isStale('contracts')) missingEvidence.push(`API contract evidence is stale (>${maxAgeHours}h).`)

  if (input.migrationsApplied === false) blockers.push('Required database migrations are not yet applied.')
  else if (input.migrationsApplied !== true) missingEvidence.push('Database migration verification missing.')
  else if (isStale('migrations')) missingEvidence.push(`Database migration evidence is stale (>${maxAgeHours}h).`)

  if (input.authFlowVerified === false) blockers.push('Authentication/session lifecycle check failed.')
  else if (input.authFlowVerified !== true) missingEvidence.push('Authentication callback & logout verification missing.')
  else if (isStale('auth')) missingEvidence.push(`Authentication evidence is stale (>${maxAgeHours}h).`)

  if (input.billingSandboxVerified === false) blockers.push('Billing sandbox check failed.')
  else if (input.billingSandboxVerified !== true) manualChecks.push('Verify billing checkout, webhook replay, and cancellation in provider sandbox.')

  if (input.envConfigured === false) blockers.push('Required environment configuration is missing.')
  else if (input.envConfigured !== true) manualChecks.push('Confirm all required deployment environment variables are configured (values redacted).')

  if (input.rollbackPlanDocumented !== true) followUps.push('Document rollback owner and procedure before production deployment.')

  const status: ReleaseReadinessReport['status'] =
    blockers.length > 0 ? 'blocked' : missingEvidence.length > 0 ? 'incomplete' : 'ready'

  return {
    status,
    environment: input.environment,
    blockers,
    followUps,
    manualChecks,
    missingEvidence,
    evidenceTimestamps: ts
  }
}

export function formatReleaseReadinessMarkdown(repoFullName: string, commitSha: string, report: ReleaseReadinessReport): string {
  const section = (title: string, items: string[]) => [
    `### ${title} (${items.length})`,
    ...(items.length ? items.map(i => `- ${i}`) : ['_None._']),
    ''
  ]
  return [
    `## PRIX Release Readiness — \`${repoFullName}\` (${report.environment})`,
    `**Status:** \`${report.status}\` · **Commit:** \`${commitSha.slice(0, 8)}\``,
    '',
    ...section('Release Blockers', report.blockers),
    ...section('Missing Evidence', report.missingEvidence),
    ...section('Recommended Follow-ups', report.followUps),
    ...section('Manual Checks', report.manualChecks)
  ].join('\n')
}
