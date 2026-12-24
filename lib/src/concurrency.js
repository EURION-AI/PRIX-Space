"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getPrLimit = getPrLimit;
exports.getAiLimit = getAiLimit;
exports.getAiLimitHits = getAiLimitHits;
exports.incrementAiLimitHit = incrementAiLimitHit;
exports.getGithubLimit = getGithubLimit;
exports.resetConcurrencyLimits = resetConcurrencyLimits;
const p_limit_1 = __importDefault(require("p-limit"));
/**
 * PRIX CONCURRENCY QUEUES
 *
 * Separate limiters for outer PR jobs and inner LLM calls to prevent
 * re-entrant p-limit deadlocks when concurrent PRs hit max capacity.
 */
let prLimitInstance = null;
let aiLimitInstance = null;
let githubLimitInstance = null;
const DEFAULT_PR_LIMIT = 4;
const DEFAULT_AI_LIMIT = 6;
let aiLimitHits = 0;
/**
 * Outer PR-level concurrency limiter (never used inside per-file LLM calls).
 */
function getPrLimit(limit = DEFAULT_PR_LIMIT) {
    if (!prLimitInstance) {
        prLimitInstance = (0, p_limit_1.default)(limit);
        console.log(`[CONCURRENCY] Initialized global PR queue with limit: ${limit}`);
    }
    return prLimitInstance;
}
/**
 * Inner AI-call concurrency limiter (used strictly around LLM HTTP requests).
 */
function getAiLimit(limit = DEFAULT_AI_LIMIT) {
    if (!aiLimitInstance) {
        aiLimitInstance = (0, p_limit_1.default)(limit);
        console.log(`[CONCURRENCY] Initialized global AI queue with limit: ${limit}`);
    }
    return aiLimitInstance;
}
function getAiLimitHits() {
    return aiLimitHits;
}
function incrementAiLimitHit() {
    aiLimitHits++;
    console.log(`[CONCURRENCY] AI concurrency limit hit (total: ${aiLimitHits})`);
}
/**
 * Global GitHub API concurrency limiter.
 */
function getGithubLimit(limit = 20) {
    if (!githubLimitInstance) {
        githubLimitInstance = (0, p_limit_1.default)(limit);
        console.log(`[CONCURRENCY] Initialized global GitHub queue with limit: ${limit}`);
    }
    return githubLimitInstance;
}
/**
 * Reset limiters (primarily for unit tests).
 */
function resetConcurrencyLimits() {
    prLimitInstance = null;
    aiLimitInstance = null;
    githubLimitInstance = null;
    aiLimitHits = 0;
}
//# sourceMappingURL=concurrency.js.map