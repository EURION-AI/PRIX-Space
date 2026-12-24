"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const verifier_1 = require("./verifier");
const makeIssue = (overrides = {}) => ({
    severity: 'major',
    type: 'security',
    title: 'SQL Injection',
    description: 'User input interpolated into SQL query',
    impact: 'Attackers can read or modify the database',
    confidence: 0.8,
    startLine: 11,
    endLine: 11,
    ...overrides
});
const patch = '@@ -10,3 +10,3 @@\n const x = 1\n-const y = 2\n+const y = db.query(`SELECT * FROM u WHERE id = ${id}`)\n return y';
describe('verifier (Pass-2 critic)', () => {
    test('rejects issues outside changed hunks deterministically (zero LLM call)', async () => {
        const chatStructured = jest.fn();
        const client = { chatStructured, chat: jest.fn() };
        const res = await (0, verifier_1.verifyIssues)([makeIssue({ startLine: 500, endLine: 500 })], patch, patch, 'src/db.ts', client, true);
        expect(res.kept).toHaveLength(0);
        expect(res.rejected).toHaveLength(1);
        expect(res.rejected[0].reason).toMatch(/outside changed hunks/i);
        expect(chatStructured).not.toHaveBeenCalled();
    });
    test('filters false positives and adjusts confidence via structured verifier', async () => {
        const client = {
            chatStructured: jest.fn().mockResolvedValue({
                decisions: [
                    { index: 0, keep: true, adjustedConfidence: 0.95 },
                    { index: 1, keep: false, reason: 'Style nitpick' }
                ]
            }),
            chat: jest.fn()
        };
        const res = await (0, verifier_1.verifyIssues)([
            makeIssue({ title: 'SQL Injection', startLine: 11 }),
            makeIssue({ title: 'Add JSDoc comment', severity: 'info', startLine: 11 })
        ], patch, patch, 'src/db.ts', client, true);
        expect(res.kept).toHaveLength(1);
        expect(res.kept[0].title).toBe('SQL Injection');
        expect(res.kept[0].confidence).toBe(0.95);
        expect(res.rejected).toHaveLength(1);
        expect(res.rejected[0].reason).toBe('Style nitpick');
    });
    test('fails open if verifier LLM call throws', async () => {
        const client = {
            chatStructured: jest.fn().mockRejectedValue(new Error('network blip')),
            chat: jest.fn()
        };
        const res = await (0, verifier_1.verifyIssues)([makeIssue()], patch, patch, 'src/db.ts', client, true);
        expect(res.kept).toHaveLength(1);
        expect(res.rejected).toHaveLength(0);
    });
    test('skips LLM call when verifier is disabled', async () => {
        const chatStructured = jest.fn();
        const client = { chatStructured, chat: jest.fn() };
        const res = await (0, verifier_1.verifyIssues)([makeIssue()], patch, patch, 'src/db.ts', client, false);
        expect(res.kept).toHaveLength(1);
        expect(chatStructured).not.toHaveBeenCalled();
    });
});
describe('global judge & model inversion', () => {
    const origJudge = process.env.OPENROUTER_JUDGE_MODEL;
    afterEach(() => {
        if (origJudge) {
            process.env.OPENROUTER_JUDGE_MODEL = origJudge;
        }
        else {
            delete process.env.OPENROUTER_JUDGE_MODEL;
        }
    });
    test('detects AI-authored PRs from branch prefixes and commit trailers', () => {
        expect((0, verifier_1.detectAiAuthoredPR)(['feat: add login'], 'cursor/fix-auth').isAiAuthored).toBe(true);
        expect((0, verifier_1.detectAiAuthoredPR)(['fix: bug\n\nCo-Authored-By: Claude <noreply@anthropic.com>'], 'feat/ui')
            .detectedAuthor).toBe('anthropic');
        expect((0, verifier_1.detectAiAuthoredPR)(['feat: human commit'], 'feat/profile').isAiAuthored).toBe(false);
    });
    test('selects opposing OPENROUTER_JUDGE_MODEL when configured', () => {
        process.env.OPENROUTER_JUDGE_MODEL = 'qwen/qwen3.7-flash';
        expect((0, verifier_1.selectJudgeModel)('deepseek/deepseek-v4.1-flash', {
            isAiAuthored: true,
            detectedAuthor: 'anthropic',
            reason: 'trailer'
        })).toBe('qwen/qwen3.7-flash');
    });
    test('scores, deduplicates, and filters below minScore', async () => {
        const client = {
            chatStructured: jest.fn().mockResolvedValue({
                judgments: [
                    { index: 0, score: 9, keep: true },
                    { index: 1, score: 8, keep: true, duplicateOf: 0, reason: 'Same root cause' },
                    { index: 2, score: 5, keep: true, reason: 'Minor nitpick' }
                ]
            }),
            chat: jest.fn()
        };
        const res = await (0, verifier_1.judgeAllIssues)([
            { ...makeIssue({ title: 'SQLi main' }), filename: 'src/db.ts', agent: 'security' },
            { ...makeIssue({ title: 'SQLi dup' }), filename: 'src/db.ts', agent: 'bug-logic' },
            { ...makeIssue({ title: 'Minor hint' }), filename: 'src/util.ts', agent: 'perf-breaking' }
        ], client, { minScore: 7, enabled: true });
        expect(res.kept).toHaveLength(1);
        expect(res.kept[0].title).toBe('SQLi main');
        expect(res.kept[0].judgeScore).toBe(9);
        expect(res.rejected).toHaveLength(2);
        expect(res.rejected[0].reason).toContain('Duplicate of issue #0');
    });
});
//# sourceMappingURL=verifier.test.js.map