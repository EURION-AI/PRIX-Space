"use strict";
/**
 * PRIX Pass-2 Verifier / Critic
 *
 * Uses a fast, cheap OpenRouter model to cross-check candidate review issues
 * against the actual annotated diff, filtering out hallucinations, nitpicks,
 * and issues not caused by the PR changes.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyIssues = verifyIssues;
exports.detectAiAuthoredPR = detectAiAuthoredPR;
exports.selectJudgeModel = selectJudgeModel;
exports.judgeAllIssues = judgeAllIssues;
const zod_1 = require("zod");
const diff_utils_1 = require("./diff-utils");
const VerifierDecisionSchema = zod_1.z.object({
    decisions: zod_1.z.array(zod_1.z.object({
        index: zod_1.z.number().int().min(0),
        keep: zod_1.z.boolean(),
        reason: zod_1.z.string().optional(),
        adjustedConfidence: zod_1.z.number().min(0).max(1).optional()
    }))
});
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

Return JSON matching the exact schema.`;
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
                    index: { type: 'integer', minimum: 0 },
                    keep: { type: 'boolean' },
                    reason: { type: 'string' },
                    adjustedConfidence: { type: 'number', minimum: 0, maximum: 1 }
                }
            }
        }
    }
};
/**
 * Deterministic pre-filter + LLM Pass-2 verifier.
 * Gracefully keeps issues that pass deterministic checks if the verifier call fails.
 */
async function verifyIssues(issues, annotatedDiff, rawPatch, filename, client, enabled = process.env.OPENROUTER_ENABLE_VERIFIER !== 'false') {
    if (issues.length === 0)
        return { kept: [], rejected: [] };
    const rejected = [];
    const candidates = [];
    // Step 1: Deterministic line-range sanity check (zero tokens)
    for (const issue of issues) {
        if (rawPatch && !(0, diff_utils_1.isLineInDiffHunks)(issue.startLine, rawPatch, 8)) {
            rejected.push({
                issue,
                reason: `Line ${issue.startLine} is outside changed hunks`
            });
            continue;
        }
        candidates.push(issue);
    }
    if (candidates.length === 0 || !enabled) {
        return { kept: candidates, rejected };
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
    }));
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
    ].join('\n');
    try {
        let parsed = null;
        if (typeof client.chatStructured === 'function') {
            parsed = await client.chatStructured(VERIFIER_SYSTEM_PROMPT, userPrompt, VerifierDecisionSchema, 'prix_verifier_decisions', VERIFIER_JSON_SCHEMA);
        }
        else {
            const [raw] = await client.chat(`${VERIFIER_SYSTEM_PROMPT}\n\n${userPrompt}`, {});
            const match = raw.match(/\{[\s\S]*\}/);
            if (match) {
                const result = VerifierDecisionSchema.safeParse(JSON.parse(match[0]));
                if (result.success)
                    parsed = result.data;
            }
        }
        if (!parsed) {
            return { kept: candidates, rejected };
        }
        const decisionMap = new Map(parsed.decisions.map(d => [d.index, d]));
        const kept = [];
        candidates.forEach((issue, idx) => {
            const decision = decisionMap.get(idx);
            if (!decision || decision.keep) {
                kept.push(decision?.adjustedConfidence !== undefined
                    ? { ...issue, confidence: decision.adjustedConfidence }
                    : issue);
            }
            else {
                rejected.push({
                    issue,
                    reason: decision.reason || 'Rejected by PRIX verifier pass'
                });
            }
        });
        return { kept, rejected };
    }
    catch {
        // Fail open: don't drop legitimate findings if verifier call hiccups
        return { kept: candidates, rejected };
    }
}
const AI_BRANCH_PATTERNS = [
    { pattern: /^(?:cursor|copilot|codex|devin|claude|aider|sweep)\//i, author: 'ai-agent' },
    { pattern: /^claude\//i, author: 'anthropic' },
    { pattern: /^codex\//i, author: 'openai' },
    { pattern: /^copilot\//i, author: 'openai' },
    { pattern: /^cursor\//i, author: 'cursor' }
];
const AI_TRAILER_PATTERNS = [
    { pattern: /co-authored-by:\s*claude|generated\s+(?:with|by)\s+claude/i, author: 'anthropic' },
    { pattern: /co-authored-by:\s*(?:openai|codex|chatgpt)|generated\s+by\s+codex/i, author: 'openai' },
    { pattern: /co-authored-by:\s*copilot/i, author: 'openai' },
    { pattern: /co-authored-by:\s*cursor|cursor-agent/i, author: 'cursor' },
    { pattern: /co-authored-by:\s*devin|devin-ai-integration/i, author: 'devin' }
];
/**
 * Detect whether a PR was likely authored by an AI coding agent so PRIX
 * can apply model inversion (reviewing with a different model family).
 */
function detectAiAuthoredPR(commitMessages, branchName) {
    if (branchName) {
        for (const rule of AI_BRANCH_PATTERNS) {
            if (rule.pattern.test(branchName.trim())) {
                return {
                    isAiAuthored: true,
                    detectedAuthor: rule.author,
                    reason: `branch prefix "${branchName}"`
                };
            }
        }
    }
    for (const msg of commitMessages) {
        for (const rule of AI_TRAILER_PATTERNS) {
            if (rule.pattern.test(msg)) {
                return {
                    isAiAuthored: true,
                    detectedAuthor: rule.author,
                    reason: `commit trailer matched ${rule.author}`
                };
            }
        }
    }
    return { isAiAuthored: false, detectedAuthor: null, reason: null };
}
/**
 * Choose judge model: uses OPENROUTER_JUDGE_MODEL when set (and always
 * prefers a distinct model family when model inversion is triggered).
 */
function selectJudgeModel(primaryModel, detection) {
    const configuredJudge = process.env.OPENROUTER_JUDGE_MODEL?.trim();
    if (configuredJudge && configuredJudge !== primaryModel) {
        return configuredJudge;
    }
    if (detection.isAiAuthored && configuredJudge) {
        return configuredJudge;
    }
    return primaryModel;
}
const GlobalJudgeSchema = zod_1.z.object({
    judgments: zod_1.z.array(zod_1.z.object({
        index: zod_1.z.number().int().min(0),
        score: zod_1.z.number().min(0).max(10),
        keep: zod_1.z.boolean(),
        duplicateOf: zod_1.z.number().int().min(0).nullable().optional(),
        reason: zod_1.z.string().optional()
    }))
});
const GLOBAL_JUDGE_JSON_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['judgments'],
    properties: {
        judgments: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['index', 'score', 'keep'],
                properties: {
                    index: { type: 'integer', minimum: 0 },
                    score: { type: 'number', minimum: 0, maximum: 10 },
                    keep: { type: 'boolean' },
                    duplicateOf: { type: ['integer', 'null'], minimum: 0 },
                    reason: { type: 'string' }
                }
            }
        }
    }
};
const GLOBAL_JUDGE_SYSTEM_PROMPT = `You are PRIX's Global Meta-Judge.
You see ALL candidate review comments across the entire PR at once.
Score each candidate 0–10 on (severity × confidence × actionability):
- 9–10: Definite critical bug, security vulnerability, data loss, or production crash.
- 7–8: Real bug, race condition, meaningful perf regression, or breaking API change.
- 4–6: Minor/speculative/debatable observation — DROP.
- 0–3: False positive, style nitpick, hallucination, or already handled — DROP.

Also deduplicate overlapping comments describing the same root cause (keep the highest-quality one and set duplicateOf on the others).
Return strict JSON matching the schema.`;
/**
 * PR-wide Global Judge that scores, deduplicates, and filters candidate issues
 * across all files and specialist agents in a single call.
 */
async function judgeAllIssues(candidates, client, opts) {
    if (candidates.length === 0)
        return { kept: [], rejected: [] };
    const enabled = opts?.enabled ?? process.env.OPENROUTER_ENABLE_VERIFIER !== 'false';
    const minScore = opts?.minScore ?? parseFloat(process.env.PRIX_MIN_ISSUE_SCORE || '7');
    if (!enabled) {
        return {
            kept: candidates.map(issue => ({ ...issue, judgeScore: 8 })),
            rejected: []
        };
    }
    const compact = candidates.map((issue, index) => ({
        index,
        file: issue.filename,
        lines: `${issue.startLine}-${issue.endLine}`,
        agent: issue.agent || 'review',
        severity: issue.severity,
        type: issue.type,
        confidence: issue.confidence,
        title: issue.title,
        description: issue.description.slice(0, 400),
        evidence: issue.evidence?.slice(0, 240)
    }));
    const userPrompt = [
        opts?.prSummary ? `PR Context: ${opts.prSummary.slice(0, 600)}\n` : '',
        opts?.repoRulesSummary
            ? `Repo Rules / Learned Constraints:\n${opts.repoRulesSummary.slice(0, 1200)}\n`
            : '',
        `Minimum score to keep: ${minScore}/10`,
        '',
        'Candidate Issues Across PR:',
        JSON.stringify(compact, null, 2)
    ]
        .filter(Boolean)
        .join('\n');
    try {
        let parsed = null;
        if (typeof client.chatStructured === 'function') {
            parsed = await client.chatStructured(GLOBAL_JUDGE_SYSTEM_PROMPT, userPrompt, GlobalJudgeSchema, 'prix_global_judge', GLOBAL_JUDGE_JSON_SCHEMA);
        }
        else {
            const [raw] = await client.chat(`${GLOBAL_JUDGE_SYSTEM_PROMPT}\n\n${userPrompt}`, {});
            const match = raw.match(/\{[\s\S]*\}/);
            if (match) {
                const res = GlobalJudgeSchema.safeParse(JSON.parse(match[0]));
                if (res.success)
                    parsed = res.data;
            }
        }
        if (!parsed) {
            return {
                kept: candidates.map(issue => ({ ...issue, judgeScore: minScore })),
                rejected: []
            };
        }
        const judgmentMap = new Map(parsed.judgments.map(j => [j.index, j]));
        const kept = [];
        const rejected = [];
        candidates.forEach((issue, idx) => {
            const j = judgmentMap.get(idx);
            if (!j) {
                kept.push({ ...issue, judgeScore: minScore });
                return;
            }
            const isDuplicate = typeof j.duplicateOf === 'number' && j.duplicateOf !== idx;
            if (j.keep && !isDuplicate && j.score >= minScore) {
                kept.push({ ...issue, judgeScore: j.score });
            }
            else {
                rejected.push({
                    issue,
                    judgeScore: j.score,
                    reason: isDuplicate
                        ? `Duplicate of issue #${j.duplicateOf}`
                        : j.reason || `Score ${j.score}/10 below threshold ${minScore}`
                });
            }
        });
        // Highest-score issues surface first
        kept.sort((a, b) => b.judgeScore - a.judgeScore);
        return { kept, rejected };
    }
    catch {
        return {
            kept: candidates.map(issue => ({ ...issue, judgeScore: minScore })),
            rejected: []
        };
    }
}
//# sourceMappingURL=verifier.js.map