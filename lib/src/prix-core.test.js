"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
jest.mock('p-limit', () => ({
    __esModule: true,
    default: (concurrency) => {
        let active = 0;
        const queue = [];
        const next = () => {
            if (active >= concurrency || queue.length === 0)
                return;
            active++;
            const run = queue.shift();
            run();
        };
        return (fn) => new Promise((resolve, reject) => {
            queue.push(() => {
                Promise.resolve()
                    .then(fn)
                    .then(resolve, reject)
                    .finally(() => {
                    active--;
                    next();
                });
            });
            next();
        });
    }
}));
jest.mock('p-retry', () => ({
    __esModule: true,
    default: (fn) => fn(),
    AbortError: class AbortError extends Error {
        constructor(msg) {
            super(msg);
            this.name = 'AbortError';
        }
    }
}));
const bot_1 = require("./bot");
const options_1 = require("./options");
const concurrency_1 = require("./concurrency");
const dedup_1 = require("./dedup");
describe('OpenRouter config, concurrency deadlock safety & scoped dedup', () => {
    const originalEnv = process.env;
    beforeEach(() => {
        process.env = { ...originalEnv };
        (0, concurrency_1.resetConcurrencyLimits)();
    });
    afterAll(() => {
        process.env = originalEnv;
    });
    test('reads plug-and-play OpenRouter models from env vars', () => {
        process.env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash';
        process.env.OPENROUTER_LIGHT_MODEL = 'google/gemini-2.5-flash';
        process.env.OPENROUTER_FALLBACK_MODELS =
            'qwen/qwen3-235b-a22b-2507, openai/gpt-oss-120b, deepseek/deepseek-v4.1-flash';
        expect(options_1.Options.getEnvModel()).toBe('deepseek/deepseek-v4.1-flash');
        expect(options_1.Options.getEnvLightModel()).toBe('google/gemini-2.5-flash');
        expect((0, bot_1.buildFallbackChain)(options_1.Options.getEnvModel())).toEqual([
            'qwen/qwen3-235b-a22b-2507',
            'openai/gpt-oss-120b'
        ]);
    });
    test('outer PR limiter and inner AI limiter do NOT deadlock at max saturation', async () => {
        const prLimit = (0, concurrency_1.getPrLimit)(2);
        const aiLimit = (0, concurrency_1.getAiLimit)(2);
        const tasks = [1, 2, 3, 4].map(id => prLimit(async () => {
            return aiLimit(async () => {
                await new Promise(r => setTimeout(r, 15));
                return id * 10;
            });
        }));
        const results = await Promise.all(tasks);
        expect(results).toEqual([10, 20, 30, 40]);
    });
    test('scoped dedup caches isolate concurrent PRs and respect file paths', async () => {
        const prA = (0, dedup_1.createDedupCache)();
        const prB = (0, dedup_1.createDedupCache)();
        await prA.registerIssue('src/a.ts', 'security', 10, 12, 'Missing auth check');
        // Same issue pattern in DIFFERENT file must NOT be suppressed
        expect(await prA.isDuplicateIssue('src/b.ts', 'security', 10, 12, 'Missing auth check')).toBe(false);
        // Same issue in SAME file IS suppressed
        expect(await prA.isDuplicateIssue('src/a.ts', 'security', 10, 12, 'Missing auth check')).toBe(true);
        // Clearing PR B must NOT wipe PR A
        await prB.clear();
        expect(await prA.isDuplicateIssue('src/a.ts', 'security', 10, 12, 'Missing auth check')).toBe(true);
    });
});
//# sourceMappingURL=prix-core.test.js.map