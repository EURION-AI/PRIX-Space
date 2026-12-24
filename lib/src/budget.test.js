"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const budget_1 = require("./budget");
describe('PRIX 30% USD Budget Caps', () => {
    const origRatio = process.env.PRIX_BUDGET_CAP_RATIO;
    beforeEach(() => {
        delete process.env.PRIX_BUDGET_CAP_RATIO;
        (0, budget_1.clearAllSpendLedger)();
    });
    afterAll(() => {
        if (origRatio) {
            process.env.PRIX_BUDGET_CAP_RATIO = origRatio;
        }
        else {
            delete process.env.PRIX_BUDGET_CAP_RATIO;
        }
    });
    it('calculates 30% caps for every tier accurately', () => {
        expect((0, budget_1.getEffectiveBudgetCapUsd)('free')).toBe(0);
        expect((0, budget_1.getEffectiveBudgetCapUsd)('starter')).toBe(0.9); // 2.99 * 0.30
        expect((0, budget_1.getEffectiveBudgetCapUsd)('pro')).toBe(1.8); // 5.99 * 0.30
        expect((0, budget_1.getEffectiveBudgetCapUsd)('pro_plus')).toBe(2.7); // 8.99 * 0.30
        expect((0, budget_1.getEffectiveBudgetCapUsd)('team')).toBe(5.7); // 19.00 * 0.30
    });
    it('honors custom DB usage_limit_cap override on paid tiers only', () => {
        expect((0, budget_1.getEffectiveBudgetCapUsd)('pro', 3.5)).toBe(3.5);
        expect((0, budget_1.getEffectiveBudgetCapUsd)('free', 10)).toBe(0);
    });
    it('keeps free tier strictly on free_only mode', () => {
        const res = (0, budget_1.evaluateBudgetMode)('free', 0);
        expect(res.mode).toBe('free_only');
        expect(res.useFreeModel).toBe(true);
        expect(res.enableAgentTools).toBe(false);
        expect(res.capUsd).toBe(0);
    });
    it('gracefully degrades paid tiers: full -> lite (75%) -> free_only (100%)', () => {
        // Pro cap = $1.80
        const full = (0, budget_1.evaluateBudgetMode)('pro', 0.5);
        expect(full.mode).toBe('full');
        expect(full.enableAgentTools).toBe(true);
        expect(full.useFreeModel).toBe(false);
        expect(full.warning).toBeUndefined();
        const lite = (0, budget_1.evaluateBudgetMode)('pro', 1.4); // 77.7%
        expect(lite.mode).toBe('lite');
        expect(lite.enableAgentTools).toBe(false);
        expect(lite.useFreeModel).toBe(false);
        expect(lite.warning).toContain('lite mode');
        const capped = (0, budget_1.evaluateBudgetMode)('pro', 1.8); // 100%
        expect(capped.mode).toBe('free_only');
        expect(capped.enableAgentTools).toBe(false);
        expect(capped.useFreeModel).toBe(true);
        expect(capped.remainingUsd).toBe(0);
        expect(capped.warning).toContain('free models');
    });
    it('tracks monthly per-user spend across multiple PRs', () => {
        const jan = new Date('2026-01-15T00:00:00Z');
        const feb = new Date('2026-02-01T00:00:00Z');
        (0, budget_1.recordUserSpend)(42, 0.25, jan);
        (0, budget_1.recordUserSpend)(42, 0.55, jan);
        expect((0, budget_1.getUserSpentUsd)(42, jan)).toBeCloseTo(0.8, 6);
        expect((0, budget_1.getUserSpentUsd)(42, feb)).toBe(0);
        const evalStarter = (0, budget_1.evaluateBudgetMode)('starter', (0, budget_1.getUserSpentUsd)(42, jan));
        expect(evalStarter.mode).toBe('lite'); // 0.80 / 0.90 = 88.9%
    });
});
//# sourceMappingURL=budget.test.js.map