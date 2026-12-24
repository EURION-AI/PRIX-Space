"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const cache_1 = require("./cache");
const comment_parser_1 = require("./comment-parser");
describe('review/cache & review/comment-parser', () => {
    beforeEach(() => {
        (0, cache_1.clearFailedFixCache)();
    });
    test('hashString is deterministic and generates compact keys', () => {
        expect((0, cache_1.hashString)('abc')).toBe((0, cache_1.hashString)('abc'));
        expect((0, cache_1.hashString)('abc')).not.toBe((0, cache_1.hashString)('xyz'));
        expect((0, cache_1.getFixCacheKey)('src/a.ts', 1, 5, 'const x = 1')).toContain('src/a.ts:1-5:');
    });
    test('shouldSkipDiff skips comment-only and whitespace-only diffs', () => {
        const commentsOnly = [
            '@@ -1,2 +1,2 @@',
            '--- a/foo.ts',
            '+++ b/foo.ts',
            '-// old comment',
            '+// new comment',
            '+   '
        ].join('\n');
        const realCode = [
            '@@ -1,2 +1,2 @@',
            '-const x = 1',
            '+const x = 2'
        ].join('\n');
        expect((0, cache_1.shouldSkipDiff)(commentsOnly)).toBe(true);
        expect((0, cache_1.shouldSkipDiff)(realCode)).toBe(false);
    });
    test('response, validation, and failed-fix caches store and retrieve entries', () => {
        (0, cache_1.setCachedResponse)('resp-1', '{"issues":[]}');
        expect((0, cache_1.getCachedResponse)('resp-1')).toBe('{"issues":[]}');
        expect((0, cache_1.getCachedResponse)('missing')).toBeNull();
        (0, cache_1.setCachedValidation)('val-1', true);
        expect((0, cache_1.getCachedValidation)('val-1')).toEqual({ valid: true, error: undefined });
        (0, cache_1.markFailedFix)('fix-1');
        expect((0, cache_1.hasFailedFix)('fix-1')).toBe(true);
        (0, cache_1.clearFailedFixCache)();
        expect((0, cache_1.hasFailedFix)('fix-1')).toBe(false);
    });
    test('parseReviewCommentBody extracts severity, title, description, confidence, and diff', () => {
        const body = [
            '🔴 security | Critical',
            '',
            '*SQL Injection*',
            '',
            'User input is interpolated directly into query.',
            '',
            '**Confidence:** ✅ **High** (92%)',
            '',
            '<details>',
            '<summary>🛠 Suggested Fix</summary>',
            '',
            '```diff',
            '-query(`SELECT * FROM u WHERE id = ${id}`)',
            '+query("SELECT * FROM u WHERE id = $1", [id])',
            '```',
            '',
            '</details>'
        ].join('\n');
        const parsed = (0, comment_parser_1.parseReviewCommentBody)(body, 'src/db.ts', 42);
        expect(parsed).not.toBeNull();
        expect(parsed.severity).toBe('critical');
        expect(parsed.filename).toBe('src/db.ts');
        expect(parsed.startLine).toBe(42);
        expect(parsed.confidence).toBeCloseTo(0.92, 2);
        expect(parsed.remedy).toContain('SELECT * FROM u WHERE id = $1');
    });
});
//# sourceMappingURL=review-helpers.test.js.map