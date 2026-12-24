"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const tools_1 = require("./tools");
const specialists_1 = require("./specialists");
const investigator_1 = require("./investigator");
function createMockBackend(files) {
    return {
        async readFile(path) {
            return Object.prototype.hasOwnProperty.call(files, path) ? files[path] : null;
        },
        async searchSymbol(symbol) {
            const hits = [];
            for (const [path, content] of Object.entries(files)) {
                const lines = content.split('\n');
                lines.forEach((line, idx) => {
                    if (line.includes(symbol)) {
                        hits.push({ path, line: idx + 1, snippet: line });
                    }
                });
            }
            return hits;
        }
    };
}
describe('PRIX Agent Tools', () => {
    it('clamps slices to 120 lines and numbers them', () => {
        const content = Array.from({ length: 200 }, (_, i) => `line_${i + 1}`).join('\n');
        const slice = (0, tools_1.sliceFileContent)('src/big.ts', content, 10, 190);
        expect(slice.startLine).toBe(10);
        expect(slice.endLine).toBe(129);
        expect(slice.truncated).toBe(true);
        expect(slice.content.startsWith('10: line_10')).toBe(true);
    });
    it('extracts top-level exports and declarations', () => {
        const content = [
            'const privateVar = 1',
            'export function doWork(a: string) { return a }',
            'export interface Config { debug: boolean }',
            'export type Mode = "fast" | "strict"'
        ].join('\n');
        const exports = (0, tools_1.extractExportsAndTypes)(content);
        expect(exports).toHaveLength(3);
        expect(exports[0]).toContain('export function doWork');
    });
    it('finds candidate test paths for source files', () => {
        const paths = (0, tools_1.candidateTestPaths)('src/auth/jwt.ts');
        expect(paths).toContain('src/auth/jwt.test.ts');
        expect(paths).toContain('src/auth/__tests__/jwt.test.ts');
    });
    it('executes all 4 read-only tools against backend', async () => {
        const backend = createMockBackend({
            'src/service.ts': 'export function runAuth() { return true }\nrunAuth()',
            'src/service.test.ts': 'import {runAuth} from "./service"'
        });
        const execute = (0, tools_1.createAgentToolExecutor)(backend);
        const slice = await execute('get_file_slice', { path: 'src/service.ts', startLine: 1, endLine: 2 });
        expect(slice).toContain('1: export function runAuth');
        const refs = await execute('find_symbol_references', { symbol: 'runAuth' });
        expect(refs).toContain('src/service.test.ts');
        const exports = await execute('get_file_exports_or_types', { path: 'src/service.ts' });
        expect(exports).toContain('export function runAuth');
        const tests = await execute('get_related_tests', { path: 'src/service.ts' });
        expect(tests).toContain('src/service.test.ts');
    });
});
describe('PRIX Specialist Micro-Agents', () => {
    it('runs all 3 specialists in parallel with identical userPrompt prefix', async () => {
        const seenPrompts = [];
        const client = {
            async chatStructured(_sys, user, _schema, name) {
                seenPrompts.push(user);
                if (name.includes('security')) {
                    return {
                        issues: [
                            {
                                severity: 'critical',
                                type: 'security',
                                title: 'SQL injection risk',
                                description: 'String interpolation used in SQL query',
                                impact: 'Arbitrary query execution',
                                confidence: 0.9,
                                startLine: 12,
                                endLine: 14,
                                needsContext: true
                            }
                        ]
                    };
                }
                return { issues: [] };
            }
        };
        const res = await (0, specialists_1.runSpecialistAgents)('src/db.ts', '+ query(`SELECT ${id}`)', client, {
            repoRulesPrefix: 'Use parameterized queries'
        });
        expect(seenPrompts).toHaveLength(3);
        expect(seenPrompts[0]).toBe(seenPrompts[1]);
        expect(seenPrompts[1]).toBe(seenPrompts[2]);
        expect(res.candidates).toHaveLength(1);
        expect(res.candidates[0].agent).toBe('security');
        expect(res.candidates[0].filename).toBe('src/db.ts');
        expect(res.failedAgents).toHaveLength(0);
    });
});
describe('PRIX Tier 2 Investigator', () => {
    it('flags high-risk issues and passes through low-risk ones', () => {
        expect((0, investigator_1.isHighRiskCandidate)({
            filename: 'src/auth.ts',
            agent: 'bug-logic',
            severity: 'minor',
            type: 'logic',
            title: 'Token check skipped',
            description: 'Missing JWT expiry check',
            impact: 'Expired token accepted',
            confidence: 0.8,
            startLine: 10,
            endLine: 12
        })).toBe(true);
        expect((0, investigator_1.isHighRiskCandidate)({
            filename: 'src/ui/label.ts',
            agent: 'perf-breaking',
            severity: 'minor',
            type: 'performance',
            title: 'Minor label copy allocation',
            description: 'Creates small temp array once on mount',
            impact: 'Negligible',
            confidence: 0.5,
            startLine: 4,
            endLine: 6
        })).toBe(false);
    });
    it('investigates only high-risk candidates and applies verdict', async () => {
        const backend = createMockBackend({ 'src/auth.ts': 'verifyJwt(token)' });
        let calls = 0;
        const client = {
            async chatWithTools() {
                calls++;
                return {
                    text: JSON.stringify({
                        confirmed: false,
                        adjustedConfidence: 0.2,
                        evidence: 'src/auth.ts:1 already calls verifyJwt'
                    }),
                    toolCalls: [{ toolName: 'get_file_slice', args: {}, output: '1: verifyJwt(token)' }],
                    turnsUsed: 2,
                    hitBudget: false
                };
            }
        };
        const results = await (0, investigator_1.investigateHighRiskCandidates)([
            {
                filename: 'src/auth.ts',
                agent: 'security',
                severity: 'security',
                type: 'security',
                title: 'Missing JWT verification',
                description: 'Token might not be verified',
                impact: 'Auth bypass',
                confidence: 0.7,
                startLine: 1,
                endLine: 2
            },
            {
                filename: 'src/ui/label.ts',
                agent: 'perf-breaking',
                severity: 'minor',
                type: 'performance',
                title: 'Small array copy',
                description: 'Minor copy',
                impact: 'Tiny',
                confidence: 0.5,
                startLine: 2,
                endLine: 3
            }
        ], backend, client);
        expect(calls).toBe(1);
        expect(results[0].investigated).toBe(true);
        expect(results[0].confirmed).toBe(false);
        expect(results[0].toolCallsUsed).toBe(1);
        expect(results[1].investigated).toBe(false);
        expect(results[1].confirmed).toBe(true);
    });
});
//# sourceMappingURL=agent.test.js.map