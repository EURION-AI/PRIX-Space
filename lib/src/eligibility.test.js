"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const eligibility_1 = require("./eligibility");
const supabase_1 = require("./supabase");
jest.mock('./supabase', () => ({
    db: {
        query: jest.fn(),
        getPool: jest.fn()
    }
}));
describe('AI spend & audit log persistence (eligibility.ts)', () => {
    const mockQuery = jest.fn();
    const mockRelease = jest.fn();
    beforeEach(() => {
        jest.clearAllMocks();
        mockQuery.mockResolvedValue({ rows: [] });
        supabase_1.db.query.mockResolvedValue({ rows: [] });
        supabase_1.db.getPool.mockReturnValue({
            connect: jest.fn().mockResolvedValue({
                query: mockQuery,
                release: mockRelease
            })
        });
    });
    it('persists ai_spend_usd and ai_tokens_monthly in incrementConsumption', async () => {
        await (0, eligibility_1.incrementConsumption)(12345, 'review', undefined, {
            costUsd: 0.0123,
            tokensUsed: 4500.6
        });
        expect(supabase_1.db.query).toHaveBeenCalledTimes(1);
        const [sql, params] = supabase_1.db.query.mock.calls[0];
        expect(sql).toContain('ai_spend_usd = COALESCE(ai_spend_usd, 0) + $2');
        expect(sql).toContain('ai_tokens_monthly = COALESCE(ai_tokens_monthly, 0) + $3');
        expect(params).toEqual([12345, 0.0123, 4501]);
    });
    it('commits transaction with extended audit_logs columns in logAuditCompletion', async () => {
        await (0, eligibility_1.logAuditCompletion)(777, 'org/repo', 42, {
            operationType: 'review',
            modelUsed: 'deepseek/deepseek-v4.1-flash-1214',
            tokensUsed: 12000,
            costUsd: 0.0042,
            durationMs: 1850
        });
        const calls = mockQuery.mock.calls;
        expect(calls[0][0]).toBe('BEGIN');
        expect(calls[1][0]).toContain('UPDATE user_consumption');
        expect(calls[1][1]).toEqual([777, 0.0042, 12000]);
        expect(calls[2][0]).toContain('INSERT INTO audit_logs');
        expect(calls[2][1]).toEqual([
            777,
            'org/repo',
            42,
            'review',
            'deepseek/deepseek-v4.1-flash-1214',
            12000,
            0.0042,
            1850
        ]);
        expect(calls[3][0]).toBe('COMMIT');
        expect(mockRelease).toHaveBeenCalledTimes(1);
    });
    it('clamps negative/missing metrics cleanly to zero / null', async () => {
        await (0, eligibility_1.logAuditCompletion)(888, 'org/repo2', 9, {
            costUsd: -5,
            tokensUsed: -100,
            durationMs: -12
        });
        const calls = mockQuery.mock.calls;
        expect(calls[1][1]).toEqual([888, 0, 0]);
        expect(calls[2][1]).toEqual([888, 'org/repo2', 9, 'review', null, 0, 0, 0]);
    });
    it('rolls back and releases client if INSERT fails', async () => {
        mockQuery
            .mockResolvedValueOnce({ rows: [] }) // BEGIN
            .mockResolvedValueOnce({ rows: [] }) // UPDATE
            .mockRejectedValueOnce(new Error('insert failed')); // INSERT
        await expect((0, eligibility_1.logAuditCompletion)(999, 'org/repo3', 1, { costUsd: 0.01 })).rejects.toThrow('insert failed');
        expect(mockQuery).toHaveBeenCalledWith('ROLLBACK');
        expect(mockRelease).toHaveBeenCalledTimes(1);
    });
    it('resets ai_spend_usd and ai_tokens_monthly in resetUserConsumption', async () => {
        await (0, eligibility_1.resetUserConsumption)(12345);
        const [sql, params] = supabase_1.db.query.mock.calls[0];
        expect(sql).toContain('ai_spend_usd = 0, ai_tokens_monthly = 0');
        expect(params).toEqual([12345]);
    });
});
//# sourceMappingURL=eligibility.test.js.map