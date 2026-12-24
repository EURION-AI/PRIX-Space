/**
 * PRIX Pass-2 Verifier / Critic
 *
 * Uses a fast, cheap OpenRouter model to cross-check candidate review issues
 * against the actual annotated diff, filtering out hallucinations, nitpicks,
 * and issues not caused by the PR changes.
 */

import {z} from 'zod'
import type {ReviewIssue} from './schemas'
import {isLineInDiffHunks} from './diff-utils'

const VerifierDecisionSchema = z.object({
  decisions: z.array(
    z.object({
      index: z.number().int().min(0),
      keep: z.boolean(),
      reason: z.string().optional(),
      adjustedConfidence: z.number().min(0).max(1).optional()
    })
  )
})

export interface VerifierClient {
  chatStructured?<T>(
    systemPrompt: string,
    userPrompt: string,
    schema: z.ZodType<T>,
    schemaName: string,
    jsonSchema: Record<string, unknown>
  ): Promise<T | null>
  chat(message: string, ids: any): Promise<[string, any]>
}

export interface VerifyResult {
  kept: ReviewIssue[]
  rejected: Array<{issue: ReviewIssue; reason: string}>
}

const VERIFIER_SYSTEM_PROMPT = `You are PRIX's strict code-review verifier.
Your job is to REJECT false positives, hallucinations, style nitpicks, and issues not directly caused by the provided diff.

KEEP an issue ONLY if ALL are true:
1. It references code that actually exists in the diff.
2. It is a real bug, security vulnerability, race condition, crash, memory leak, or meaningful performance issue.
3. It is actionable and accurate (not speculative "maybe check if..." commentary).

REJECT an issue if:
- It complains about formatting, naming, comments, or missing JSDoc.
- It hallucinates a variable, function, or line that does not match the diff.
- The diff already handles the condition.
- It is low-value noise.

Return JSON matching the exact schema.`

const VERIFIER_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decisions'],
  properties: {
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'keep'],
        properties: {
          index: {type: 'integer', minimum: 0},
          keep: {type: 'boolean'},
          reason: {type: 'string'},
          adjustedConfidence: {type: 'number', minimum: 0, maximum: 1}
        }
      }
    }
  }
}

/**
 * Deterministic pre-filter + LLM Pass-2 verifier.
 * Gracefully keeps issues that pass deterministic checks if the verifier call fails.
 */
export async function verifyIssues(
  issues: ReviewIssue[],
  annotatedDiff: string,
  rawPatch: string,
  filename: string,
  client: VerifierClient,
  enabled: boolean = process.env.OPENROUTER_ENABLE_VERIFIER !== 'false'
): Promise<VerifyResult> {
  if (issues.length === 0) return {kept: [], rejected: []}

  const rejected: Array<{issue: ReviewIssue; reason: string}> = []
  const candidates: ReviewIssue[] = []

  // Step 1: Deterministic line-range sanity check (zero tokens)
  for (const issue of issues) {
    if (rawPatch && !isLineInDiffHunks(issue.startLine, rawPatch, 8)) {
      rejected.push({
        issue,
        reason: `Line ${issue.startLine} is outside changed hunks`
      })
      continue
    }
    candidates.push(issue)
  }

  if (candidates.length === 0 || !enabled) {
    return {kept: candidates, rejected}
  }

  // Step 2: Cheap LLM critic pass
  const compactCandidates = candidates.map((issue, index) => ({
    index,
    severity: issue.severity,
    type: issue.type,
    lines: `${issue.startLine}-${issue.endLine}`,
    title: issue.title,
    description: issue.description,
    confidence: issue.confidence
  }))

  const userPrompt = [
    `File: ${filename}`,
    '',
    'Diff:',
    '```diff',
    annotatedDiff.slice(0, 12000),
    '```',
    '',
    'Candidate Issues:',
    JSON.stringify(compactCandidates, null, 2)
  ].join('\n')

  try {
    let parsed: z.infer<typeof VerifierDecisionSchema> | null = null

    if (typeof client.chatStructured === 'function') {
      parsed = await client.chatStructured(
        VERIFIER_SYSTEM_PROMPT,
        userPrompt,
        VerifierDecisionSchema,
        'prix_verifier_decisions',
        VERIFIER_JSON_SCHEMA
      )
    } else {
      const [raw] = await client.chat(`${VERIFIER_SYSTEM_PROMPT}\n\n${userPrompt}`, {})
      const match = raw.match(/\{[\s\S]*\}/)
      if (match) {
        const result = VerifierDecisionSchema.safeParse(JSON.parse(match[0]))
        if (result.success) parsed = result.data
      }
    }

    if (!parsed) {
      return {kept: candidates, rejected}
    }

    const decisionMap = new Map(parsed.decisions.map(d => [d.index, d]))
    const kept: ReviewIssue[] = []

    candidates.forEach((issue, idx) => {
      const decision = decisionMap.get(idx)
      if (!decision || decision.keep) {
        kept.push(
          decision?.adjustedConfidence !== undefined
            ? {...issue, confidence: decision.adjustedConfidence}
            : issue
        )
      } else {
        rejected.push({
          issue,
          reason: decision.reason || 'Rejected by PRIX verifier pass'
        })
      }
    })

    return {kept, rejected}
  } catch {
    // Fail open: don't drop legitimate findings if verifier call hiccups
    return {kept: candidates, rejected}
  }
}
