"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const store_1 = require("./store");
describe('PRIX Memory Store (no live DB required)', () => {
    const originalDbUrl = process.env.DATABASE_URL;
    beforeEach(() => {
        delete process.env.DATABASE_URL;
    });
    afterAll(() => {
        if (originalDbUrl) {
            process.env.DATABASE_URL = originalDbUrl;
        }
        else {
            delete process.env.DATABASE_URL;
        }
    });
    it('builds normalized learned rule text with directory scope', () => {
        const rule = (0, store_1.buildLearnedRuleText)('Missing try/catch', 'src/handlers/user.ts', 'Handled by global Express error middleware');
        expect(rule).toContain('src/handlers/**');
        expect(rule).toContain('global Express error middleware');
    });
    it('formats active learned rules for prompt injection', () => {
        const block = (0, store_1.formatLearnedRulesForPrompt)([
            {
                repoFullName: 'org/repo',
                ruleText: 'Ignore missing try/catch in handlers',
                sourceKind: 'reply'
            }
        ]);
        expect(block).toContain('Learned Repo Preferences');
        expect(block).toContain('- Ignore missing try/catch in handlers');
    });
    it('gracefully no-ops when DATABASE_URL is unset', async () => {
        const id = await (0, store_1.saveReviewIssue)({
            repoFullName: 'org/repo',
            prNumber: 1,
            filePath: 'src/a.ts',
            startLine: 1,
            endLine: 2,
            severity: 'major',
            issueType: 'bug',
            title: 'Test issue',
            description: 'Desc'
        });
        expect(id).toBeNull();
        expect(await (0, store_1.getOpenIssuesForPR)('org/repo', 1)).toEqual([]);
        expect(await (0, store_1.getActiveLearnedRules)('org/repo')).toEqual([]);
    });
});
//# sourceMappingURL=store.test.js.map