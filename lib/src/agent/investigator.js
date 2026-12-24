"use strict";
/**
 * PRIX Tier 2 Bounded Investigation Agent
 *
 * Triggered ONLY on high-risk hunks/candidates (security, auth, SQL, crypto,
 * concurrency, critical/major severity, or specialist flags `needsContext`).
 * Uses OpenRouter tool calling to verify assumptions against the real repo
 * before passing findings to the Global Judge.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.isHighRiskCandidate = isHighRiskCandidate;
exports.investigateHighRiskCandidates = investigateHighRiskCandidates;
const zod_1 = require("zod");
const tools_1 = require("./tools");
const InvestigationVerdictSchema = zod_1.z.object({
    confirmed: zod_1.z.boolean(),
    adjustedConfidence: zod_1.z.number().min(0).max(1),
    evidence: zod_1.z.string(),
    refinedDescription: zod_1.z.string().optional()
});
const HIGH_RISK_KEYWORDS = /\b(auth|token|jwt|password|secret|sql|query|exec|eval|crypto|cipher|hash|mutex|lock|race|payment|billing|stripe|webhook|permission|rbac|csrf|ssrf|xss|injection|deserialize|pickle|yaml\.load|delete\s+from|drop\s+table)\b/i;
/**
 * Determine whether a candidate issue warrants Tier 2 tool-calling verification.
 */
function isHighRiskCandidate(issue) {
    if (issue.needsContext)
        return true;
    if (issue.severity === 'critical' || issue.severity === 'security')
        return true;
    if (issue.type === 'security' || issue.type === 'async' || issue.type === 'memory')
        return true;
    const combined = `${issue.filename} ${issue.title} ${issue.description}`;
    return HIGH_RISK_KEYWORDS.test(combined);
}
const INVESTIGATOR_SYSTEM_PROMPT = `You are PRIX's Tier 2 code investigator.
You have read-only tools to inspect the repository before confirming or dismissing a candidate PR issue.

Instructions:
1. Use at most a few targeted tool calls (e.g., get_file_slice, find_symbol_references, get_file_exports_or_types) to check whether the issue is genuinely real or already handled elsewhere.
2. When you have enough evidence, respond ONLY with a JSON object matching:
{
  "confirmed": true | false,
  "adjustedConfidence": 0.0-1.0,
  "evidence": "concise factual reason citing file:line",
  "refinedDescription": "optional improved description if confirmed"
}
Do NOT invent facts. If a helper or middleware already prevents the bug, set confirmed=false.`;
function parseVerdict(raw) {
    if (!raw)
        return null;
    const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    const jsonText = fenced ? fenced[1] : cleaned;
    const first = jsonText.indexOf('{');
    const last = jsonText.lastIndexOf('}');
    if (first === -1 || last === -1 || last <= first)
        return null;
    try {
        const parsed = JSON.parse(jsonText.slice(first, last + 1));
        const checked = InvestigationVerdictSchema.safeParse(parsed);
        return checked.success ? checked.data : null;
    }
    catch {
        return null;
    }
}
/**
 * Run bounded Tier 2 investigation on high-risk candidate issues.
 * Low-risk candidates pass straight through without spending tool calls.
 */
async function investigateHighRiskCandidates(candidates, backend, client, opts) {
    const enabled = opts?.enabled ?? process.env.PRIX_ENABLE_AGENT_TOOLS !== 'false';
    const maxCandidates = opts?.maxCandidates ?? 4;
    const maxTurns = opts?.maxTurns ?? parseInt(process.env.PRIX_AGENT_MAX_TURNS || '4', 10);
    const maxToolCalls = opts?.maxToolCalls ?? parseInt(process.env.PRIX_AGENT_MAX_TOOL_CALLS || '6', 10);
    const executeTool = (0, tools_1.createAgentToolExecutor)(backend);
    const results = [];
    let investigatedCount = 0;
    for (const issue of candidates) {
        if (!enabled || investigatedCount >= maxCandidates || !isHighRiskCandidate(issue)) {
            results.push({
                issue,
                investigated: false,
                confirmed: true,
                evidence: 'Passed through without Tier 2 investigation',
                toolCallsUsed: 0
            });
            continue;
        }
        investigatedCount++;
        const userPrompt = [
            `Investigate this candidate issue in file "${issue.filename}" (lines ${issue.startLine}-${issue.endLine}):`,
            `Severity: ${issue.severity} | Type: ${issue.type} | Confidence: ${issue.confidence}`,
            `Title: ${issue.title}`,
            `Description: ${issue.description}`,
            issue.impact ? `Impact: ${issue.impact}` : ''
        ]
            .filter(Boolean)
            .join('\n');
        try {
            const outcome = await client.chatWithTools({
                systemPrompt: INVESTIGATOR_SYSTEM_PROMPT,
                userPrompt,
                tools: tools_1.PRIX_AGENT_TOOLS,
                executeTool,
                maxTurns,
                maxToolCalls,
                maxTokens: 900
            });
            const verdict = parseVerdict(outcome.text);
            if (!verdict) {
                // Fail open when verdict is unparseable so real issues aren't silently lost
                results.push({
                    issue,
                    investigated: true,
                    confirmed: true,
                    evidence: 'Investigation completed without structured verdict; kept for Global Judge',
                    toolCallsUsed: outcome.toolCalls.length
                });
                continue;
            }
            const refinedIssue = {
                ...issue,
                confidence: verdict.adjustedConfidence,
                description: verdict.refinedDescription || issue.description
            };
            results.push({
                issue: refinedIssue,
                investigated: true,
                confirmed: verdict.confirmed,
                evidence: verdict.evidence,
                toolCallsUsed: outcome.toolCalls.length
            });
        }
        catch {
            results.push({
                issue,
                investigated: true,
                confirmed: true,
                evidence: 'Tier 2 investigation failed; kept for Global Judge',
                toolCallsUsed: 0
            });
        }
    }
    return results;
}
//# sourceMappingURL=investigator.js.map