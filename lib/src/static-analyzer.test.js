"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const static_analyzer_1 = require("./static-analyzer");
describe('static-analyzer', () => {
    test('detects hardcoded AWS, GitHub, and OpenRouter/OpenAI keys', () => {
        const fakeAws = 'AKIA' + '1234567890ABCDEF';
        const fakeGh = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0';
        const fakeSk = 'sk-or-v1-' + 'abcdefghijklmnopqrstuvwxyz123456';
        const findings = (0, static_analyzer_1.scanForSecrets)(`const a = "${fakeAws}"\nconst b = "${fakeGh}"\nconst c = "${fakeSk}"`);
        expect(findings.length).toBeGreaterThanOrEqual(3);
        expect(findings.every(f => f.tool === 'secrets')).toBe(true);
        expect(findings.every(f => f.severity === 'error')).toBe(true);
    });
    test('ignores obvious placeholder examples', () => {
        const findings = (0, static_analyzer_1.scanForSecrets)('OPENROUTER_API_KEY=your_openrouter_api_key_here');
        expect(findings).toHaveLength(0);
    });
    test('detects SQL injection, eval, and dangerouslySetInnerHTML in TS', async () => {
        const code = [
            'const q = `SELECT * FROM users WHERE id = ${userId}`',
            'const out = eval(input)',
            'return <div dangerouslySetInnerHTML={{__html: raw}} />'
        ].join('\n');
        const res = await (0, static_analyzer_1.analyzeStatic)(code, 'src/db.tsx');
        const rules = res.findings.map(f => f.rule);
        expect(rules).toContain('sql-injection');
        expect(rules).toContain('no-eval');
        expect(rules).toContain('xss-dangerously-set-html');
    });
    test('detects unsafe Python deserialization', async () => {
        const code = 'obj = pickle.loads(data)\ncfg = yaml.load(raw)';
        const res = await (0, static_analyzer_1.analyzeStatic)(code, 'app.py');
        const rules = res.findings.map(f => f.rule);
        expect(rules.filter(r => r === 'unsafe-deserialization').length).toBeGreaterThanOrEqual(1);
    });
    test('formats findings cleanly for prompt injection', () => {
        expect((0, static_analyzer_1.formatStaticAnalysisFindings)([])).toContain('No secrets');
        const out = (0, static_analyzer_1.formatStaticAnalysisFindings)([
            { line: 12, severity: 'error', message: 'Boom', rule: 'no-eval', tool: 'heuristic' }
        ]);
        expect(out).toContain('ERROR [heuristic] line 12 [no-eval]: Boom');
    });
});
//# sourceMappingURL=static-analyzer.test.js.map