"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getAiLimit = getAiLimit;
exports.getGithubLimit = getGithubLimit;
const p_limit_1 = __importDefault(require("p-limit"));
/**
 * GLOBAL CONCURRENCY QUEUES
 * Shared across all PR audits and chat replies to satisfy provider limits (like OpenRouter free tier).
 */
let aiLimitInstance = null;
let githubLimitInstance = null;
/**
 * Get or initialize the global AI concurrency limiter
 */
function getAiLimit(limit = 1) {
    if (!aiLimitInstance) {
        aiLimitInstance = (0, p_limit_1.default)(limit);
        console.log(`[CONCURRENCY] Initialized global AI queue with limit: ${limit}`);
    }
    return aiLimitInstance;
}
/**
 * Get or initialize the global GitHub concurrency limiter
 */
function getGithubLimit(limit = 20) {
    if (!githubLimitInstance) {
        githubLimitInstance = (0, p_limit_1.default)(limit);
        console.log(`[CONCURRENCY] Initialized global GitHub queue with limit: ${limit}`);
    }
    return githubLimitInstance;
}
//# sourceMappingURL=concurrency.js.map