"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const options_1 = require("./options");
describe('Options env helpers & model routing', () => {
    const savedEnv = {};
    const keys = [
        'OPENROUTER_MODEL',
        'OPENROUTER_LIGHT_MODEL',
        'OPENROUTER_PAID_MODEL',
        'OPENROUTER_AUTOFIX_MODEL',
        'OPENROUTER_PLAN_MODEL',
        'OPENROUTER_JUDGE_MODEL',
        'OPENROUTER_FALLBACK_MODELS',
        'PRIX_MIN_ISSUE_SCORE'
    ];
    beforeEach(() => {
        for (const k of keys) {
            savedEnv[k] = process.env[k];
            delete process.env[k];
        }
    });
    afterEach(() => {
        for (const k of keys) {
            if (savedEnv[k] !== undefined) {
                process.env[k] = savedEnv[k];
            }
            else {
                delete process.env[k];
            }
        }
    });
    it('uses OPENROUTER_MODEL as base default for all specialized slots', () => {
        process.env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash';
        expect(options_1.Options.getEnvModel()).toBe('deepseek/deepseek-v4.1-flash');
        expect(options_1.Options.getEnvLightModel()).toBe('deepseek/deepseek-v4.1-flash');
        expect(options_1.Options.getEnvPaidModel()).toBe('deepseek/deepseek-v4.1-flash');
        expect(options_1.Options.getEnvAutofixModel()).toBe('deepseek/deepseek-v4.1-flash');
        expect(options_1.Options.getEnvPlanModel()).toBe('deepseek/deepseek-v4.1-flash');
        expect(options_1.Options.getEnvJudgeModel()).toBe('deepseek/deepseek-v4.1-flash');
    });
    it('respects explicit judge and fallback overrides', () => {
        process.env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash';
        process.env.OPENROUTER_JUDGE_MODEL = 'qwen/qwen3.7-flash';
        process.env.OPENROUTER_FALLBACK_MODELS = 'qwen/qwen3.7-flash, openai/gpt-oss-120b';
        expect(options_1.Options.getEnvJudgeModel()).toBe('qwen/qwen3.7-flash');
        expect(options_1.Options.getEnvFallbackModels()).toEqual([
            'qwen/qwen3.7-flash',
            'openai/gpt-oss-120b'
        ]);
    });
    it('clamps PRIX_MIN_ISSUE_SCORE between 0 and 10 with default 7', () => {
        expect(options_1.Options.getMinIssueScore()).toBe(7);
        process.env.PRIX_MIN_ISSUE_SCORE = '12';
        expect(options_1.Options.getMinIssueScore()).toBe(10);
        process.env.PRIX_MIN_ISSUE_SCORE = '-3';
        expect(options_1.Options.getMinIssueScore()).toBe(0);
        process.env.PRIX_MIN_ISSUE_SCORE = '8.5';
        expect(options_1.Options.getMinIssueScore()).toBe(8.5);
    });
    it('evaluates PathFilter include/exclude rules accurately', () => {
        const filter = new options_1.PathFilter(['src/**', '!src/**/*.test.ts']);
        expect(filter.check('src/bot.ts')).toBe(true);
        expect(filter.check('src/bot.test.ts')).toBe(false);
        expect(filter.check('docs/readme.md')).toBe(false);
    });
});
//# sourceMappingURL=options.test.js.map