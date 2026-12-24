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
//# sourceMappingURL=verifier.test.js.map