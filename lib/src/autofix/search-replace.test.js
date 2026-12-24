"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const search_replace_1 = require("./search-replace");
describe('SEARCH/REPLACE patch engine', () => {
    test('parses single and multiple blocks and strips <think> tags', () => {
        const llmOutput = [
            '<think>reasoning here</think>',
            '<<<<<<< SEARCH',
            'const x = 1',
            '=======',
            'const x = 2',
            '>>>>>>> REPLACE',
            '',
            '<<<<<<< SEARCH',
            'return x',
            '=======',
            'return x * 2',
            '>>>>>>> REPLACE'
        ].join('\n');
        expect((0, search_replace_1.hasSearchReplaceBlocks)(llmOutput)).toBe(true);
        const blocks = (0, search_replace_1.parseSearchReplaceBlocks)(llmOutput);
        expect(blocks).toHaveLength(2);
        expect(blocks[0]).toEqual({ search: 'const x = 1', replace: 'const x = 2' });
        expect(blocks[1]).toEqual({ search: 'return x', replace: 'return x * 2' });
    });
    test('applies exact match cleanly', () => {
        const src = 'function add(a, b) {\n  return a - b\n}\n';
        const res = (0, search_replace_1.applySearchReplaceBlocks)(src, [
            { search: '  return a - b', replace: '  return a + b' }
        ]);
        expect(res.success).toBe(true);
        expect(res.applied).toBe(1);
        expect(res.strategyUsed).toEqual(['exact']);
        expect(res.content).toBe('function add(a, b) {\n  return a + b\n}\n');
    });
    test('falls back to trimmed match and preserves target indentation', () => {
        const src = 'function f() {\n    const a = 1\n    return a\n}\n';
        const res = (0, search_replace_1.applySearchReplaceBlocks)(src, [
            { search: '  const a = 1\n  return a', replace: '  const a = 42\n  return a' }
        ]);
        expect(res.success).toBe(true);
        expect(res.strategyUsed).toEqual(['trimmed']);
        expect(res.content).toBe('function f() {\n    const a = 42\n    return a\n}\n');
    });
    test('falls back to normalized whitespace match', () => {
        const src = 'function f() {\n  const   total =  a + b\n}\n';
        const res = (0, search_replace_1.applySearchReplaceBlocks)(src, [
            { search: 'const total = a + b', replace: 'const total = (a || 0) + (b || 0)' }
        ]);
        expect(res.success).toBe(true);
        expect(res.strategyUsed).toEqual(['normalized']);
        expect(res.content).toContain('  const total = (a || 0) + (b || 0)');
    });
    test('rejects ambiguous duplicate matches safely', () => {
        const src = 'const x = 1\nconst y = 2\nconst x = 1\n';
        const res = (0, search_replace_1.applySearchReplaceBlocks)(src, [
            { search: 'const x = 1', replace: 'const x = 99' }
        ]);
        expect(res.success).toBe(false);
        expect(res.applied).toBe(0);
        expect(res.failed[0].reason).toMatch(/multiple locations/i);
    });
    test('preserves CRLF line endings when present', () => {
        const src = 'const a = 1\r\nconst b = 2\r\n';
        const res = (0, search_replace_1.applySearchReplaceBlocks)(src, [
            { search: 'const b = 2', replace: 'const b = 3' }
        ]);
        expect(res.success).toBe(true);
        expect(res.content).toBe('const a = 1\r\nconst b = 3\r\n');
    });
});
//# sourceMappingURL=search-replace.test.js.map