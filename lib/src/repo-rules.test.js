"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const repo_rules_1 = require("./repo-rules");
describe('PRIX Repo Rules & Blast Radius', () => {
    beforeEach(() => {
        (0, repo_rules_1.clearRepoRulesCache)();
    });
    it('combines and clamps repo rule files', () => {
        const { sources, text } = (0, repo_rules_1.buildRepoRulesText)([
            { path: 'AGENTS.md', content: 'Always use strict TypeScript.' },
            { path: '.prix.yml', content: 'x'.repeat(200) }
        ], 150);
        expect(sources).toEqual(['AGENTS.md', '.prix.yml']);
        expect(text).toContain('AGENTS.md');
        expect(text).toContain('[truncated]');
    });
    it('caches loaded repo rules per cacheKey', async () => {
        let readCount = 0;
        const backend = {
            async readFile(path) {
                readCount++;
                return path === 'CLAUDE.md' ? 'Use zod for validation.' : null;
            }
        };
        const first = await (0, repo_rules_1.loadRepoRules)('org/repo@sha1', backend);
        const second = await (0, repo_rules_1.loadRepoRules)('org/repo@sha1', backend);
        expect(first.sources).toEqual(['CLAUDE.md']);
        expect(second.combinedPromptText).toContain('zod');
        expect(readCount).toBe(4); // only fetched once across 4 candidate filenames
    });
    it('extracts changed export symbols from unified diff patch', () => {
        const patch = [
            '+export async function verifySession(token: string) {',
            '-export type UserRole = "admin" | "user"',
            '+const internalHelper = () => {}'
        ].join('\n');
        expect((0, repo_rules_1.extractChangedExportSymbols)(patch)).toEqual(['verifySession', 'UserRole']);
    });
    it('builds blast radius badge for changed exports', async () => {
        const backend = {
            async searchSymbol(symbol) {
                if (symbol === 'verifySession') {
                    return [
                        { path: 'src/routes/a.ts', line: 3, snippet: 'verifySession()' },
                        { path: 'src/routes/b.ts', line: 5, snippet: 'verifySession()' },
                        { path: 'src/routes/a.ts', line: 10, snippet: 'verifySession()' }
                    ];
                }
                return [];
            }
        };
        const report = await (0, repo_rules_1.computeBlastRadius)(['verifySession'], backend);
        expect(report.totalDownstreamCallers).toBe(2);
        expect(report.badgeMarkdown).toContain('Blast Radius (LOW)');
        expect(report.badgeMarkdown).toContain('`verifySession` (2)');
    });
});
//# sourceMappingURL=repo-rules.test.js.map