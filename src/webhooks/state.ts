import {Options} from '../options'

// Process locking and deduplication state shared across webhook handlers
export const activeIssuePlans = new Map<string, Set<string>>()
export const repoLocks = new Set<string>()
export const completedPlans = new Set<string>() // "${repoFullName}:${issueNumber}"
export const reviewedPRs = new Map<string, string>() // "${repoFullName}:${prNumber}" -> head.sha

export interface PRContext {
  owner: string
  repo: string
  prNumber: number | null
  issueNumber: number | null
  isValid: boolean
  eventType: string
  hasPullRequestObject: boolean
}

/**
 * Centralized helper to extract PR context from both pull_request and issue_comment events
 */
export function getPRContext(context: any): PRContext {
  const payload = context.payload || {}
  const repo = context.repo()
  const eventType = context.name || 'unknown'

  if (payload.pull_request?.number) {
    return {
      owner: repo.owner,
      repo: repo.repo,
      prNumber: payload.pull_request.number,
      issueNumber: payload.pull_request.number,
      isValid: true,
      eventType,
      hasPullRequestObject: true
    }
  }

  if (payload.issue?.pull_request && payload.issue.number) {
    return {
      owner: repo.owner,
      repo: repo.repo,
      prNumber: payload.issue.number,
      issueNumber: payload.issue.number,
      isValid: true,
      eventType,
      hasPullRequestObject: true
    }
  }

  return {
    owner: repo.owner,
    repo: repo.repo,
    prNumber: null,
    issueNumber: payload.issue?.number || null,
    isValid: false,
    eventType,
    hasPullRequestObject: !!payload.issue?.pull_request
  }
}

export function getOptionsFromEnv(): Options {
  const primaryModel = Options.getEnvModel()
  const lightModel = Options.getEnvLightModel()
  return new Options(
    process.env.LOG_LEVEL === 'debug',
    false,
    false,
    '0',
    false,
    false,
    null,
    '',
    lightModel,
    primaryModel,
    process.env.MODEL_TEMPERATURE || '0.0',
    process.env.RETRIES || '3',
    process.env.TIMEOUT_MS || '120000',
    process.env.CONCURRENCY_LIMIT || '6',
    process.env.GITHUB_CONCURRENCY_LIMIT || '6',
    process.env.API_BASE_URL || 'https://openrouter.ai/api/v1',
    process.env.LANGUAGE || 'en-US',
    process.env.CREATE_REMEDY_PR === 'true',
    process.env.ENABLE_AUTO_PR === 'true',
    process.env.STRICT_MODE === 'true'
  )
}
