/**
 * PRIX Tier 1 Parallel Specialist Micro-Agents
 *
 * Runs 3 focused structured micro-agents in parallel against the SAME
 * static diff prefix so OpenRouter implicit prompt caching hits across
 * all 3 calls while cutting latency and raising signal density.
 */

import {z} from 'zod'
import type {ReviewIssue} from '../schemas'

export type SpecialistRole = 'bug-logic' | 'security' | 'perf-breaking'

export interface CandidateIssue extends ReviewIssue {
  filename: string
  agent: SpecialistRole
  needsContext?: boolean
}

const SpecialistIssueSchema = z.object({
  severity: z.enum(['critical', 'major', 'minor', 'info', 'security', 'bug', 'performance']),
  type: z.enum([
    'security',
    'bug',
    'performance',
    'mutation',
    'syntax',
    'null-safety',
    'async',
    'memory',
    'logic',
    'reliability'
  ]),
  title: z.string().min(1),
  description: z.string().min(1),
  impact: z.string().min(1),
  fix: z.string().optional(),
  confidence: z.number().min(0).max(1),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  needsContext: z.boolean().optional()
})

const SpecialistResponseSchema = z.object({
  issues: z.array(SpecialistIssueSchema)
})

const SPECIALIST_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['issues'],
  properties: {
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'severity',
          'type',
          'title',
          'description',
          'impact',
          'confidence',
          'startLine',
          'endLine'
        ],
        properties: {
          severity: {
            type: 'string',
            enum: ['critical', 'major', 'minor', 'info', 'security', 'bug', 'performance']
          },
          type: {
            type: 'string',
            enum: [
              'security',
              'bug',
              'performance',
              'mutation',
              'syntax',
              'null-safety',
              'async',
              'memory',
              'logic',
              'reliability'
            ]
          },
          title: {type: 'string'},
          description: {type: 'string'},
          impact: {type: 'string'},
          fix: {type: 'string'},
          confidence: {type: 'number', minimum: 0, maximum: 1},
          startLine: {type: 'integer', minimum: 1},
          endLine: {type: 'integer', minimum: 1},
          needsContext: {type: 'boolean'}
        }
      }
    }
  }
}

export interface StructuredClient {
  chatStructured<T>(
    systemPrompt: string,
    userPrompt: string,
    schema: z.ZodType<T>,
    schemaName: string,
    jsonSchema: Record<string, unknown>,
    maxTokens?: number
  ): Promise<T | null>
}

const SPECIALIST_PROMPTS: Record<SpecialistRole, string> = {
  'bug-logic': `You are PRIX's Bug & Logic Specialist.
ONLY report real correctness bugs directly caused by the diff:
- null/undefined dereferences, off-by-one errors, inverted conditions
- unhandled promise rejections, race conditions, deadlocks
- broken contracts, wrong return values, swallowed exceptions
- state mutation bugs and edge-case crashes

Set needsContext=true if confirming the bug requires checking a caller, type, or middleware outside the diff.
Do NOT report style, formatting, naming, or speculative nitpicks. Return {"issues":[]} if clean.`,

  security: `You are PRIX's Security Specialist.
ONLY report real security vulnerabilities introduced or exposed by the diff:
- SQL/NoSQL/command/template injection, eval, unsafe deserialization
- auth/authz bypass, IDOR, missing permission checks, CSRF, SSRF
- XSS, path traversal, open redirects, insecure crypto, weak randomness
- hardcoded secrets, leaked tokens, sensitive data in logs

Set needsContext=true if verification requires checking middleware, routes, or callers outside the diff.
Return {"issues":[]} if clean.`,

  'perf-breaking': `You are PRIX's Performance & Breaking-Change Specialist.
ONLY report meaningful performance regressions or breaking API changes in the diff:
- N+1 DB/network calls, unbounded loops/caches, memory leaks, missing cleanup
- blocking sync I/O on hot paths, accidental O(n^2) on large collections
- changed public function signatures, removed exports, breaking payload changes

Set needsContext=true if callers across the repo need checking.
Return {"issues":[]} if clean.`
}

export interface SpecialistRunResult {
  candidates: CandidateIssue[]
  agentCounts: Record<SpecialistRole, number>
  failedAgents: SpecialistRole[]
}

/**
 * Run all 3 specialist micro-agents in parallel against the same annotated diff.
 * Shares the exact same userPrompt prefix for OpenRouter sticky KV prompt caching.
 */
export async function runSpecialistAgents(
  filename: string,
  annotatedDiff: string,
  client: StructuredClient,
  opts?: {
    repoRulesPrefix?: string
    roles?: SpecialistRole[]
    maxTokens?: number
  }
): Promise<SpecialistRunResult> {
  const roles: SpecialistRole[] = opts?.roles ?? [
    'bug-logic',
    'security',
    'perf-breaking'
  ]

  // Keep userPrompt 100% identical across all 3 specialist calls for cache hits
  const sharedUserPrompt = [
    opts?.repoRulesPrefix ? `Repository Rules & Learned Constraints:\n${opts.repoRulesPrefix}\n` : '',
    `File: ${filename}`,
    '',
    'Annotated Diff:',
    '```diff',
    annotatedDiff.slice(0, 16000),
    '```',
    '',
    'Return strict JSON matching the schema with only high-signal issues.'
  ]
    .filter(Boolean)
    .join('\n')

  const settled = await Promise.allSettled(
    roles.map(role =>
      client.chatStructured(
        SPECIALIST_PROMPTS[role],
        sharedUserPrompt,
        SpecialistResponseSchema,
        `prix_specialist_${role.replace('-', '_')}`,
        SPECIALIST_JSON_SCHEMA,
        opts?.maxTokens ?? 1400
      )
    )
  )

  const candidates: CandidateIssue[] = []
  const agentCounts: Record<SpecialistRole, number> = {
    'bug-logic': 0,
    security: 0,
    'perf-breaking': 0
  }
  const failedAgents: SpecialistRole[] = []

  settled.forEach((result, idx) => {
    const role = roles[idx]
    if (result.status !== 'fulfilled' || !result.value) {
      failedAgents.push(role)
      return
    }
    for (const issue of result.value.issues) {
      const normalizedEnd = Math.max(issue.startLine, issue.endLine)
      candidates.push({
        ...issue,
        endLine: normalizedEnd,
        filename,
        agent: role
      })
      agentCounts[role]++
    }
  })

  return {candidates, agentCounts, failedAgents}
}
