/**
 * Full Repository Health Audit Engine (Phase 3.1 / Roadmap §3.4)
 *
 * Thin re-export barrel preserving existing import paths.
 */

export * from './audit/types'
export {detectCircularDependencies} from './audit/cycles'
export {analyzeIndexedEntries, buildFindingKey} from './audit/checks'
export {compareAuditFindings} from './audit/diff'
export {renderAuditMarkdown} from './audit/report'
export {
  createIssueForFinding,
  runRepositoryAudit,
  updateFindingStatus,
  upsertAuditSchedule
} from './audit/store'
