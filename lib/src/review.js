"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.run = exports.recordPROutcome = exports.createRemedyPR = exports.codeReview = exports.repo = exports.context = void 0;
const utils_1 = require("./utils");
const ts_morph_1 = require("ts-morph");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const file_filter_1 = require("./file-filter");
<<<<<<< HEAD
const generated_filter_1 = require("./generated-filter");
const rate_limiter_1 = require("./rate-limiter");
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
// Escape special regex characters in a string for safe interpolation into regex/shell
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Removed @actions imports for Probot migration
let error = console.error;
let info = console.log;
let warning = console.warn;
const p_limit_1 = __importDefault(require("p-limit"));
const bot_1 = require("./bot");
const commenter_1 = require("./commenter");
<<<<<<< HEAD
const schemas_1 = require("./schemas");
const dedup_1 = require("./dedup");
const inputs_1 = require("./inputs");
const static_analyzer_1 = require("./static-analyzer");
=======
const inputs_1 = require("./inputs");
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
const options_1 = require("./options");
const octokit_1 = require("./octokit");
const tokenizer_1 = require("./tokenizer");
const web_tree_sitter_1 = __importDefault(require("web-tree-sitter"));
const context_1 = require("./context");
const events_1 = require("./analytics/events");
const auto_fix_quota_1 = require("./auto-fix-quota");
/**
 * Helper to safely extract PR number from both pull_request and issue_comment events
 */
function getSafePRNumber(context) {
    const payload = context.payload || {};
    // Try to extract from pull_request event
    if (payload.pull_request?.number) {
        return payload.pull_request.number;
    }
    // Try to extract from issue_comment event (comment on PR)
    if (payload.issue?.pull_request && payload.issue.number) {
        return payload.issue.number;
    }
    // No PR number found
    return null;
}
exports.context = new Proxy({}, {
    get(target, prop) {
        return (context_1.als.getStore()?.probotContext)[prop];
    }
});
exports.repo = new Proxy({}, {
    get(target, prop) {
        return (context_1.als.getStore()?.repo)[prop];
    }
});
const ignoreKeyword = '@ai-pr-reviewer: ignore';
// =============================================================================
// ADVANCED OPTIMIZATION CONSTANTS
// =============================================================================
// Token budget constants
const MAX_PROMPT_TOKENS = 1200;
const MAX_RESPONSE_TOKENS = 600;
// Model routing thresholds
const SMALL_DIFF_THRESHOLD_LINES = 5; // Use light model for tiny diffs
const MEDIUM_DIFF_THRESHOLD_LINES = 20; // Use heavy model for larger diffs
// Cache TTL
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Auto-PR safety constraints
const MAX_AUTO_PR_LINES = 15; // Maximum lines for safe auto-PR
const TELEMETRY_FILE = 'daily_stats.json';
const LEARNING_FILE = 'learning_stats.json';
// Global adaptive weights
const confidenceWeights = {
<<<<<<< HEAD
    parser: 25,
    llm: 15,
    remedy: 40,
    indicators: 20
=======
    parser: 30,
    llm: 30,
    remedy: 25,
    indicators: 15
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
};
/**
 * Load or create daily stats
 */
const loadDailyStats = () => {
    const today = new Date().toISOString().split('T')[0];
    try {
        if (fs.existsSync(TELEMETRY_FILE)) {
            const data = JSON.parse(fs.readFileSync(TELEMETRY_FILE, 'utf8'));
            if (data.date === today) {
                return data;
            }
        }
    }
    catch (e) {
        info(`Could not load telemetry: ${e}`);
    }
    // Return fresh stats for today
    return {
        date: today,
        totalReviews: 0,
        strictParse: 0,
        fallbackParse: 0,
        rawFallback: 0,
        lgtm: 0,
        empty: 0,
        highConfidence: 0,
        mediumConfidence: 0,
        lowConfidence: 0,
        autoPREligible: 0,
        commentOnly: 0,
        avgTokensPerReview: 0,
        avgResponseTime: 0
    };
};
/**
 * Save daily stats to JSON file
 */
const saveDailyStats = (stats) => {
    try {
        fs.writeFileSync(TELEMETRY_FILE, JSON.stringify(stats, null, 2));
    }
    catch (e) {
        warning(`Failed to save telemetry: ${e}`);
    }
};
/**
 * Load or create learning stats
 */
const loadLearningStats = () => {
    const today = new Date().toISOString().split('T')[0];
    try {
        if (fs.existsSync(LEARNING_FILE)) {
            const data = JSON.parse(fs.readFileSync(LEARNING_FILE, 'utf8'));
            if (data.date === today) {
                return data;
            }
        }
    }
    catch (e) {
        info(`Could not load learning stats: ${e}`);
    }
    return {
        date: today,
        acceptedPRs: 0,
        rejectedPRs: 0,
        modifiedPRs: 0,
        autoPRSuccessRate: 0,
        acceptanceRatio: 0
    };
};
/**
 * Save learning stats to JSON file
 */
const saveLearningStats = (stats) => {
    try {
        fs.writeFileSync(LEARNING_FILE, JSON.stringify(stats, null, 2));
    }
    catch (e) {
        warning(`Failed to save learning stats: ${e}`);
    }
};
/**
 * Adjust confidence weights based on historical success data
 */
const adjustWeights = (metrics) => {
    const originalWeights = { ...confidenceWeights };
    // If auto-PR success rate is low, increase AST validation weight
    if (metrics.autoPRSuccessRate < 0.7 && metrics.acceptedPRs > 5) {
        confidenceWeights.llm = Math.max(20, confidenceWeights.llm - 5);
        confidenceWeights.remedy = Math.min(35, confidenceWeights.remedy + 5);
        info(`📊 Adjusted weights: low success rate (${metrics.autoPRSuccessRate}) - increased AST validation weight`);
    }
    // If acceptance ratio is high, increase LLM confidence weight
    if (metrics.acceptanceRatio > 0.8 && metrics.acceptedPRs > 10) {
        confidenceWeights.llm = Math.min(35, confidenceWeights.llm + 5);
        confidenceWeights.parser = Math.max(25, confidenceWeights.parser - 5);
        info(`📊 Adjusted weights: high acceptance ratio (${metrics.acceptanceRatio}) - increased LLM confidence weight`);
    }
    // Log if weights changed
    if (JSON.stringify(originalWeights) !== JSON.stringify(confidenceWeights)) {
        info(`📊 New confidence weights: ${JSON.stringify(confidenceWeights)}`);
    }
};
/**
 * Record PR outcome for learning loop
 */
const recordPROutcome = (outcome) => {
    if (outcome === 'accepted')
        learningStats.acceptedPRs++;
    else if (outcome === 'rejected')
        learningStats.rejectedPRs++;
    else
        learningStats.modifiedPRs++;
    // Update success rate and acceptance ratio
    const total = learningStats.acceptedPRs + learningStats.rejectedPRs;
    if (total > 0) {
        learningStats.autoPRSuccessRate = learningStats.acceptedPRs / total;
        learningStats.acceptanceRatio =
            learningStats.acceptedPRs /
                (learningStats.acceptedPRs + learningStats.modifiedPRs);
    }
    saveLearningStats(learningStats);
    info(`📊 PR outcome recorded: ${outcome} (success rate: ${learningStats.autoPRSuccessRate.toFixed(2)}, acceptance: ${learningStats.acceptanceRatio.toFixed(2)})`);
    // Adjust weights based on new data
    adjustWeights(learningStats);
};
exports.recordPROutcome = recordPROutcome;
/**
 * Record a parser metric with persistence
 */
const recordParserMetric = (type, confidence) => {
    dailyStats[type]++;
    dailyStats.totalReviews++;
    if (confidence) {
        if (confidence === 'high')
            dailyStats.highConfidence++;
        if (confidence === 'medium')
            dailyStats.mediumConfidence++;
        if (confidence === 'low')
            dailyStats.lowConfidence++;
    }
    info(`📊 Parser metric: ${type} = ${dailyStats[type]} (total: ${dailyStats.totalReviews})`);
    saveDailyStats(dailyStats);
};
/**
 * Record action taken based on confidence
 */
const recordConfidenceAction = (action) => {
    if (action === 'autoPR')
        dailyStats.autoPREligible++;
    if (action === 'commentOnly')
        dailyStats.commentOnly++;
    saveDailyStats(dailyStats);
};
// =============================================================================
// SEMANTIC CONFIDENCE SCORING
// =============================================================================
/**
 * Extract confidence signal from LLM response
 * Looks for explicit confidence statements like "Confidence: 95%"
 */
const extractLLMConfidence = (response) => {
    const confidenceRegex = /confidence[:\s]+(\d+)%?/i;
    const match = response.match(confidenceRegex);
    if (match) {
        return parseInt(match[1], 10) / 100;
    }
    // Check for certainty keywords
    const highCertainty = /\b(certain|definitely|clearly|obvious|critical|severe)\b/i;
    const lowCertainty = /\b(maybe|possibly|might|could|unclear|consider)\b/i;
    if (highCertainty.test(response))
        return 0.9;
    if (lowCertainty.test(response))
        return 0.5;
    return 0.7; // Default moderate confidence
};
/**
 * Calculate semantic confidence combining multiple signals
 */
const calculateSemanticConfidence = (parserConfidence, llmConfidence, hasRemedy, astValid, hasReviewIndicators) => {
    let score = 0;
    // Parser confidence (adaptive weight)
    if (parserConfidence === 'high')
        score += confidenceWeights.parser;
    else if (parserConfidence === 'medium')
        score += Math.floor(confidenceWeights.parser * 0.67);
    else
        score += Math.floor(confidenceWeights.parser * 0.33);
    // LLM confidence (adaptive weight)
    score += Math.floor(llmConfidence * confidenceWeights.llm);
    // Has remedy with valid AST (adaptive weight)
    if (hasRemedy && astValid)
        score += confidenceWeights.remedy;
    else if (hasRemedy)
        score += Math.floor(confidenceWeights.remedy * 0.6);
    // Has review indicators (adaptive weight)
    if (hasReviewIndicators)
        score += confidenceWeights.indicators;
    // Map to confidence level
    if (score >= 70)
        return 'high';
    if (score >= 40)
        return 'medium';
    return 'low';
};
/**
 * Determine if review is eligible for auto-PR based on confidence
<<<<<<< HEAD
 * CRITICAL FIX: Require AST validation for auto-PR, confidence alone is insufficient
 */
const isAutoPREligible = (confidence, hasRemedy, astValid) => {
    // Must have AST validation - non-negotiable
    if (!astValid)
        return false;
    // Must have remedy
    if (!hasRemedy)
        return false;
    // Must be high confidence (already conservative due to weight changes)
    return confidence === 'high';
=======
 */
const isAutoPREligible = (confidence, hasRemedy, astValid) => {
    return confidence === 'high' && hasRemedy && astValid;
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
};
/**
 * Determine if review should be comment-only based on confidence
 */
const isCommentOnly = (confidence) => {
    return confidence === 'low';
};
// Global stats instances
const dailyStats = loadDailyStats();
const learningStats = loadLearningStats();
// =============================================================================
// SMART CACHING LAYERS
// =============================================================================
// Failed fix cache (existing)
const failedFixCache = new Map();
// Response cache: hash(filename+diff) -> {response, timestamp}
const responseCache = new Map();
// Validation cache: hash(filename+remedy) -> {valid, error, timestamp}
const validationCache = new Map();
// Duplicate processing prevention: Set of processed diff hashes per PR
const processedDiffs = new Set();
// =============================================================================
// DYNAMIC CONTEXT WINDOW
// =============================================================================
/**
 * Get adaptive context window based on diff size
 * Small diffs need less context, large diffs need more
 */
const getContextWindow = (diffSize) => {
    if (diffSize <= 3)
        return 8; // Tiny change: minimal context
    if (diffSize <= 10)
        return 15; // Small change: moderate context
    if (diffSize <= 30)
        return 20; // Medium change: standard context
    return 25; // Large change: expanded context
};
// =============================================================================
// TRIVIAL DIFF DETECTION (Fast Path)
// =============================================================================
/**
 * Detect if a diff is trivial (no logic changes)
 * Patterns: comments, whitespace, string literals, logging only
 */
const isTrivialDiff = (diff) => {
    const lines = diff.split('\n');
    let codeLines = 0;
    let trivialLines = 0;
    const trivialPatterns = [
        /^\s*\/\/.*$/, // Single-line comments
        /^\s*\/\*.*$/, // Multi-line comment start
        /^\s*\*\/.*$/, // Multi-line comment end
        /^\s*\*.*$/, // JSDoc/comment continuation
        /^\s*$/, // Empty lines
        /^\s*console\.(log|warn|error|info|debug)\s*\(/, // Logging
        /^\s*debugger\s*;?$/, // Debugger statements
        /^\s*\/\/\s*TODO|FIXME|NOTE|HACK|XXX/i, // Marker comments
        /^[\+\-]\s*['"`]/, // String literal changes only
        /^\s*import\s+.*\s+from\s+['"]/, // Import statement changes
        /^\s*export\s+(default\s+)?/, // Export statement changes
        /^\s*\}\s*$/, // Closing braces (formatting)
        /^\s*\{\s*$/ // Opening braces (formatting)
    ];
    const logicPatterns = [
        /\b(if|else|for|while|switch|case|break|return|throw|try|catch|finally|async|await|function|class|const|let|var)\b/,
        /[\+\-\*\/\=\!\&\|\>\<]=?/,
        /\b(true|false|null|undefined)\b/
    ];
    for (const line of lines) {
        if (!line.startsWith('+') && !line.startsWith('-'))
            continue;
        const content = line.slice(1).trim();
        if (content === '')
            continue;
        codeLines++;
        // Check if line matches trivial patterns
        const isTrivial = trivialPatterns.some(p => p.test(content));
        // Check if line contains logic (override trivial status)
        const hasLogic = logicPatterns.some(p => p.test(content));
        if (isTrivial && !hasLogic) {
            trivialLines++;
        }
    }
    // If >80% of changed lines are trivial, treat as trivial diff
    return codeLines > 0 && trivialLines / codeLines >= 0.8;
};
// =============================================================================
// HEURISTIC SKIP PATTERNS
// =============================================================================
/**
 * Check if diff is safe to skip entirely (comments/whitespace only)
 */
const shouldSkipDiff = (diff) => {
    const lines = diff.split('\n');
    for (const line of lines) {
        if (!line.startsWith('+') && !line.startsWith('-'))
            continue;
        const content = line.slice(1).trim();
        // If any non-trivial code change, don't skip
        if (content === '')
            continue;
        // Check for actual code (not just comments/whitespace)
        const isJustComment = /^\/\/.*/.test(content) ||
            /^\/\*.*/.test(content) ||
            /^\*.*/.test(content);
        const isJustWhitespace = content === '';
        if (!isJustComment && !isJustWhitespace) {
            return false;
        }
    }
    return true;
};
// =============================================================================
// RESPONSE CACHE UTILITIES
// =============================================================================
/**
 * Get cached review response if available and not expired
 */
const getCachedResponse = (cacheKey) => {
    const cached = responseCache.get(cacheKey);
    if (!cached)
        return null;
    if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
        responseCache.delete(cacheKey);
        return null;
    }
    return cached.response;
};
/**
 * Cache a review response
 */
const setCachedResponse = (cacheKey, response) => {
    responseCache.set(cacheKey, { response, timestamp: Date.now() });
    // Evict old entries if cache grows too large (>1000 entries)
    if (responseCache.size > 1000) {
        const now = Date.now();
        for (const [key, entry] of responseCache.entries()) {
            if (now - entry.timestamp > CACHE_TTL_MS / 2) {
                responseCache.delete(key);
            }
        }
    }
};
/**
 * Get cached validation result
 */
const getCachedValidation = (cacheKey) => {
    const cached = validationCache.get(cacheKey);
    if (!cached)
        return null;
    if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
        validationCache.delete(cacheKey);
        return null;
    }
    return { valid: cached.valid, error: cached.error };
};
/**
 * Cache a validation result
 */
const setCachedValidation = (cacheKey, valid, error) => {
    validationCache.set(cacheKey, { valid, error, timestamp: Date.now() });
};
/**
 * Clear all caches (call at start of new PR review)
 */
<<<<<<< HEAD
const clearAllCaches = async () => {
    failedFixCache.clear();
    // Don't clear response/validation caches - they're cross-PR beneficial
    processedDiffs.clear();
    await (0, dedup_1.clearDedupCache)(); // Clear dedup cache for new PR
    await (0, rate_limiter_1.cleanupRateLimits)(); // Clean up expired rate limit records
=======
const clearAllCaches = () => {
    failedFixCache.clear();
    // Don't clear response/validation caches - they're cross-PR beneficial
    processedDiffs.clear();
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
};
// =============================================================================
// MODEL ROUTING
// =============================================================================
/**
 * Determine which bot to use based on diff characteristics
 */
const selectBotForDiff = (lightBot, heavyBot, patches) => {
    const totalLines = patches.reduce((sum, [, , patch]) => {
        return sum + patch.split('\n').length;
    }, 0);
    // Small, simple diffs -> light model
    if (totalLines <= SMALL_DIFF_THRESHOLD_LINES) {
        return { bot: lightBot, reason: 'small_diff' };
    }
    // Check if trivial -> light model
    const allPatches = patches.map(([, , p]) => p).join('\n');
    if (isTrivialDiff(allPatches)) {
        return { bot: lightBot, reason: 'trivial_diff' };
    }
    // Default to heavy model for complex changes
    return { bot: heavyBot, reason: 'complex_diff' };
};
// Helper to generate cache key for a fix attempt
const getFixCacheKey = (filename, startLine, endLine, remedy) => {
    return `${filename}:${startLine}-${endLine}:${hashString(remedy)}`;
};
// Simple string hash for cache key generation
const hashString = (str) => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = (hash << 5) - hash + char;
        hash = hash & hash; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(36);
};
// Evict expired cache entries
const evictExpiredCache = () => {
    const now = Date.now();
    for (const [key, timestamp] of failedFixCache.entries()) {
        if (now - timestamp > CACHE_TTL_MS) {
            failedFixCache.delete(key);
        }
    }
};
/**
 * OPTIMIZATION: Build minimal context with DYNAMIC window sizing
 * Uses adaptive context window based on total diff size
 */
const buildMinimalContext = (fileContent, patches) => {
    if (!fileContent)
        return { context: '', windowSize: 0, totalDiffLines: 0 };
    // Calculate total diff size for adaptive window
    const totalDiffLines = patches.reduce((sum, [, , patch]) => {
        return sum + patch.split('\n').length;
    }, 0);
    // Get adaptive context window based on diff size
    const contextWindow = getContextWindow(totalDiffLines);
    const lines = fileContent.split('\n');
    const contextLineSet = new Set();
    // Add lines within dynamic context window of each change
    for (const [startLine, endLine] of patches) {
        const startIdx = Math.max(0, startLine - contextWindow - 1);
        const endIdx = Math.min(lines.length - 1, endLine + contextWindow - 1);
        for (let i = startIdx; i <= endIdx; i++) {
            contextLineSet.add(i);
        }
    }
    // Build condensed context with line numbers
    const sortedLines = Array.from(contextLineSet).sort((a, b) => a - b);
    let result = '';
    let lastLine = -2;
    for (const lineIdx of sortedLines) {
        if (lineIdx > lastLine + 1) {
            result += `\n...\n`;
        }
        result += `${lineIdx + 1}: ${lines[lineIdx]}\n`;
        lastLine = lineIdx;
    }
    return {
        context: result.trim(),
        windowSize: contextWindow,
        totalDiffLines
    };
};
/**
 * OPTIMIZATION: Trim context to fit token budget
 */
const trimContext = (context, maxTokens) => {
    const tokens = (0, tokenizer_1.getTokenCount)(context);
    if (tokens <= maxTokens)
        return context;
    // Keep start and end, remove middle
    const lines = context.split('\n');
    const keepLines = Math.floor(maxTokens / 10); // Rough estimate: 10 tokens per line
    if (keepLines >= lines.length)
        return context;
    const head = lines.slice(0, Math.floor(keepLines / 2));
    const tail = lines.slice(-Math.floor(keepLines / 2));
    return `${head.join('\n')}\n...\n${tail.join('\n')}`;
};
const codeReview = async (lightBot, heavyBot, options, prompts) => {
    const commenter = new commenter_1.Commenter();
    const project = new ts_morph_1.Project();
<<<<<<< HEAD
    // CRITICAL: Reset filter metrics at start of new PR review
    (0, generated_filter_1.resetFilterMetrics)();
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    // Evict expired cache entries and clear for new PR review
    evictExpiredCache();
    clearAllCaches(); // Includes failedFixCache, processedDiffs, etc.
    // Initialize tree-sitter
    try {
        await web_tree_sitter_1.default.init();
    }
    catch (e) {
        info(`Failed to initialize tree-sitter: ${e}`);
    }
    // Bug #6 Fix: read arch rules once per PR, not once per file
    let archRules = '';
    try {
        if (fs.existsSync('clean-architecture.md')) {
            archRules = fs.readFileSync('clean-architecture.md', 'utf8');
        }
        else if (fs.existsSync('arch-rules.md')) {
            archRules = fs.readFileSync('arch-rules.md', 'utf8');
        }
    }
    catch (e) {
        info(`Failed to read architectural rules: ${e}`);
    }
    const aiConcurrencyLimit = (0, p_limit_1.default)(options.concurrencyLimit);
    const githubConcurrencyLimit = (0, p_limit_1.default)(options.githubConcurrencyLimit);
    if (exports.context.name !== 'pull_request' &&
        exports.context.name !== 'pull_request_target') {
        warning(`Skipped: current event is ${exports.context.name}, only support pull_request event`);
        return;
    }
    if (exports.context.payload.pull_request == null) {
        warning('Skipped: context.payload.pull_request is null');
        return;
    }
    // Prevent self-recursive audits: skip PRs created by the bot
    const pr = exports.context.payload.pull_request;
    const botLogin = 'github-actions[bot]';
    const botLabels = ['prix-generated', 'ai-remedy', 'ai-generated'];
    const isBotPR = pr.user?.login === botLogin ||
        pr.user?.type === 'Bot' ||
        pr.labels?.some((label) => botLabels.includes(label.name));
    if (isBotPR) {
        info(`Skipped: PR #${pr.number} appears to be bot-generated, skipping to prevent recursive audit`);
        return;
    }
    const inputs = new inputs_1.Inputs();
    inputs.title = exports.context.payload.pull_request.title;
    if (exports.context.payload.pull_request.body != null) {
        inputs.description = commenter.getDescription(exports.context.payload.pull_request.body);
    }
    // if the description contains ignore_keyword, skip
<<<<<<< HEAD
    if (inputs.description && inputs.description.includes(ignoreKeyword)) {
=======
    if (inputs.description.includes(ignoreKeyword)) {
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        info('Skipped: description contains ignore_keyword');
        return;
    }
    // ensure system message is included in inputs
    inputs.systemMessage = options.systemMessage;
    // get SUMMARIZE_TAG message
    const prNumber = getSafePRNumber(exports.context);
    if (prNumber === null) {
        error('Cannot determine PR number from context');
        return;
    }
    const existingSummarizeCmt = await commenter.findCommentWithTag(commenter_1.SUMMARIZE_TAG, prNumber);
    let existingCommitIdsBlock = '';
    let existingSummarizeCmtBody = '';
    if (existingSummarizeCmt != null) {
        existingSummarizeCmtBody = existingSummarizeCmt.body;
        inputs.rawSummary = commenter.getRawSummary(existingSummarizeCmtBody);
        inputs.shortSummary = commenter.getShortSummary(existingSummarizeCmtBody);
        existingCommitIdsBlock = commenter.getReviewedCommitIdsBlock(existingSummarizeCmtBody);
    }
    const allCommitIds = await commenter.getAllCommitIds();
    // find highest reviewed commit id
    let highestReviewedCommitId = '';
    if (existingCommitIdsBlock !== '') {
        highestReviewedCommitId = commenter.getHighestReviewedCommitId(allCommitIds, commenter.getReviewedCommitIds(existingCommitIdsBlock));
    }
    if (highestReviewedCommitId === '' ||
        highestReviewedCommitId === exports.context.payload.pull_request.head.sha) {
        info(`Will review from the base commit: ${exports.context.payload.pull_request.base.sha}`);
        highestReviewedCommitId = exports.context.payload.pull_request.base.sha;
    }
    else {
        info(`Will review from commit: ${highestReviewedCommitId}`);
    }
    // Fetch the diff between the highest reviewed commit and the latest commit of the PR branch
    const incrementalDiff = await octokit_1.octokit.repos.compareCommits({
        owner: exports.repo.owner,
        repo: exports.repo.repo,
        base: highestReviewedCommitId,
        head: exports.context.payload.pull_request.head.sha
    });
    // Fetch the diff between the target branch's base commit and the latest commit of the PR branch
    const targetBranchDiff = await octokit_1.octokit.repos.compareCommits({
        owner: exports.repo.owner,
        repo: exports.repo.repo,
        base: exports.context.payload.pull_request.base.sha,
        head: exports.context.payload.pull_request.head.sha
    });
    const incrementalFiles = incrementalDiff.data.files;
    const targetBranchFiles = targetBranchDiff.data.files;
    if (incrementalFiles == null || targetBranchFiles == null) {
        warning('Skipped: files data is missing');
        return;
    }
    // Filter out any file that is changed compared to the incremental changes
    const files = targetBranchFiles.filter(targetBranchFile => incrementalFiles.some(incrementalFile => incrementalFile.filename === targetBranchFile.filename));
<<<<<<< HEAD
    // CRITICAL: Filter out generated files before any processing
    const nonGeneratedFiles = files.filter((f) => {
        if ((0, generated_filter_1.isGeneratedFile)(f.filename)) {
            (0, generated_filter_1.logIgnoredFile)(f.filename, 0);
            return false;
        }
        return true;
    });
    // Generate deterministic notices for generated files
    const generatedFiles = files.filter((f) => (0, generated_filter_1.isGeneratedFile)(f.filename));
    if (generatedFiles.length > 0) {
        const notices = generatedFiles.map((f) => (0, generated_filter_1.generateIgnoredFileNotice)(f.filename));
        for (const notice of notices) {
            await commenter.comment(notice, 'GENERATED_FILE_NOTICE', 'create');
        }
    }
    // Use filtered files for further processing
    const filteredFilesForProcessing = nonGeneratedFiles;
    if (filteredFilesForProcessing.length === 0) {
        warning('Skipped: all files are generated or filtered out');
=======
    if (files.length === 0) {
        warning('Skipped: files is null');
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        return;
    }
    // =============================================================================
    // SMART FILE CLASSIFICATION - PRE-LLM FILTERING
    // =============================================================================
<<<<<<< HEAD
    let classifications = [];
    let classificationsFailed = false;
    try {
        // Apply intelligent file classification BEFORE any LLM processing to save tokens
        const filenames = filteredFilesForProcessing.map((f) => f.filename);
        const { classifications: cls, metrics } = (0, file_filter_1.classifyFiles)(filenames);
        classifications = cls;
        // Log token savings metrics
        (0, file_filter_1.logTokenSavings)(metrics);
        // Generate lightweight recommendations for skipped files
        const skippedClassifications = classifications.filter(c => c && c.skipLLM);
        const recommendations = (0, file_filter_1.generateConsolidatedRecommendations)(skippedClassifications);
        // Post recommendations as comments if any files were skipped
        if (recommendations.length > 0) {
            for (const recommendation of recommendations) {
                await commenter.comment(recommendation, 'OPTIMIZATION_RECOMMENDATION', 'create');
            }
            info(`Posted ${recommendations.length} lightweight recommendation(s) for skipped files`);
        }
    }
    catch (error) {
        classificationsFailed = true;
        warning('File classification failed, falling back to basic review mode');
        // Ensure classifications array exists with default values
        classifications = filteredFilesForProcessing.map(() => ({ skipLLM: false, category: 'unknown' }));
=======
    // Apply intelligent file classification BEFORE any LLM processing to save tokens
    const filenames = files.map((f) => f.filename);
    const { classifications, metrics } = (0, file_filter_1.classifyFiles)(filenames);
    // Log token savings metrics
    (0, file_filter_1.logTokenSavings)(metrics);
    // Generate lightweight recommendations for skipped files
    const skippedClassifications = classifications.filter(c => c.skipLLM);
    const recommendations = (0, file_filter_1.generateConsolidatedRecommendations)(skippedClassifications);
    // Post recommendations as comments if any files were skipped
    if (recommendations.length > 0) {
        for (const recommendation of recommendations) {
            await commenter.comment(recommendation, 'OPTIMIZATION_RECOMMENDATION', 'create');
        }
        info(`Posted ${recommendations.length} lightweight recommendation(s) for skipped files`);
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    }
    // Now apply the existing path filter to the files that passed smart classification
    const filterSelectedFiles = [];
    const filterIgnoredFiles = [];
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
<<<<<<< HEAD
        const classification = classifications[i] || { skipLLM: false, category: 'unknown' };
=======
        const classification = classifications[i];
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        // Skip if smart classification marked it for LLM skip
        if (classification.skipLLM) {
            info(`Smart filter skipped: ${file.filename} (${classification.category})`);
            filterIgnoredFiles.push(file);
            continue;
        }
        // Apply existing path filter
        if (!options.checkPath(file.filename)) {
            info(`skip for excluded path: ${file.filename}`);
            filterIgnoredFiles.push(file);
        }
        else {
            filterSelectedFiles.push(file);
        }
    }
    if (filterSelectedFiles.length === 0) {
        warning('Skipped: filterSelectedFiles is null');
        return;
    }
    const commits = incrementalDiff.data.commits;
    if (commits.length === 0) {
        warning('Skipped: commits is null');
        return;
    }
    // find hunks to review
    const filteredFiles = await Promise.all(filterSelectedFiles.map(file => githubConcurrencyLimit(async () => {
        // retrieve file contents
        let fileContent = '';
        if (exports.context.payload.pull_request == null) {
            warning('Skipped: context.payload.pull_request is null');
            return null;
        }
        try {
            const contents = await octokit_1.octokit.repos.getContent({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                path: file.filename,
                ref: exports.context.payload.pull_request.base.sha
            });
            if (contents.data != null) {
                if (!Array.isArray(contents.data)) {
                    if (contents.data.type === 'file' &&
                        contents.data.content != null) {
                        fileContent = Buffer.from(contents.data.content, 'base64').toString();
                    }
                }
            }
        }
        catch (e) {
            warning(`Failed to get file contents: ${e}. This is OK if it's a new file.`);
        }
        let fileDiff = '';
        if (file.patch != null) {
            fileDiff = file.patch;
        }
        const patches = [];
        for (const patch of splitPatch(file.patch)) {
            const patchLines = patchStartEndLine(patch);
            if (patchLines == null) {
                continue;
            }
            const hunks = parsePatch(patch);
            if (hunks == null) {
                continue;
            }
            const hunksStr = `
---new_hunk---
\`\`\`
${hunks.newHunk}
\`\`\`

---old_hunk---
\`\`\`
${hunks.oldHunk}
\`\`\`
`;
            patches.push([
                patchLines.newHunk.startLine,
                patchLines.newHunk.endLine,
                hunksStr
            ]);
        }
        if (patches.length > 0) {
            return [file.filename, fileContent, fileDiff, patches];
        }
        else {
            return null;
        }
    })));
    // Filter out any null results
<<<<<<< HEAD
    const filesAndChanges = filteredFiles.filter((file) => file !== null);
=======
    const filesAndChanges = filteredFiles.filter(file => file !== null);
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    if (filesAndChanges.length === 0) {
        error('Skipped: no files to review');
        return;
    }
    // OPTIMIZATION: Simple status message - no summarization overhead
    let statusMsg = `Reviewing ${filesAndChanges.length} files...`;
    // Skip summarization pipeline entirely - go directly to review
    const skippedFiles = [];
    const summariesFailed = [];
    const verifiedSuggestions = [];
    if (!options.disableReview) {
        // OPTIMIZATION: No summarization filtering - review all changed files directly
        const filesAndChangesReview = filesAndChanges;
        const reviewsSkipped = [];
        // failed reviews array
        const reviewsFailed = [];
        let lgtmCount = 0;
        let reviewCount = 0;
        const doReview = async (filename, fileContent, patches, project, verifiedSuggestions) => {
            info(`reviewing ${filename}`);
            // =============================================================================
            // OPTIMIZATION 1: DUPLICATE PREVENTION
            // =============================================================================
            const allPatchesStr = patches.map(([, , p]) => p).join('\n');
            const diffHash = hashString(`${filename}:${allPatchesStr}`);
            if (processedDiffs.has(diffHash)) {
                info(`Skipping ${filename}: already processed this diff`);
                reviewsSkipped.push(filename);
                return;
            }
            processedDiffs.add(diffHash);
            // =============================================================================
            // OPTIMIZATION 2: HEURISTIC SKIP (comments/whitespace only)
            // =============================================================================
            if (shouldSkipDiff(allPatchesStr)) {
                info(`Skipping ${filename}: only comments/whitespace changes`);
                lgtmCount++;
                return;
            }
            // =============================================================================
            // OPTIMIZATION 3: RESPONSE CACHING
            // =============================================================================
            const cacheKey = hashString(`${filename}:${allPatchesStr}:${options.heavyModel}`);
            const cachedResponse = getCachedResponse(cacheKey);
            if (cachedResponse) {
                info(`Cache hit for ${filename}: using cached review`);
                // Parse and apply cached response
                const cachedReviews = parseReview(cachedResponse, patches, options.debug);
                for (const review of cachedReviews) {
                    if (!review)
                        continue;
                    reviewCount++;
                    if (review.comment.includes('LGTM')) {
                        lgtmCount++;
                        continue;
                    }
                    // Rest of processing is handled inline below - cache returns early
                }
                return;
            }
            // make a copy of inputs
            const ins = inputs.clone();
            ins.filename = filename;
<<<<<<< HEAD
            // Run static analysis before LLM review
            const staticAnalysisResult = await (0, static_analyzer_1.analyzeStatic)(fileContent, filename);
            ins.staticAnalysis = (0, static_analyzer_1.formatStaticAnalysisFindings)(staticAnalysisResult.findings);
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
            // Bug #6 Fix: use the hoisted archRules (read once per PR, not per file)
            if (archRules !== '') {
                ins.description += `\n\n### Architectural Rules\n${archRules}`;
            }
            // =============================================================================
            // OPTIMIZATION 4: MODEL ROUTING
            // =============================================================================
            const { bot: selectedBot, reason: routingReason } = selectBotForDiff(lightBot, heavyBot, patches);
            if (routingReason === 'small_diff' || routingReason === 'trivial_diff') {
                info(`Using light model for ${filename}: ${routingReason}`);
            }
            // =============================================================================
            // OPTIMIZATION 5: FAST PATH FOR TRIVIAL DIFFS
            // =============================================================================
            const isTrivial = isTrivialDiff(allPatchesStr);
            // --- DYNAMIC CONTEXT WINDOW ---
            const totalDiffLines = patches.reduce((sum, [, , patch]) => sum + patch.split('\n').length, 0);
            const contextWindow = getContextWindow(totalDiffLines);
            if (isTrivial) {
<<<<<<< HEAD
                // Fast path: send ONLY diff, minimal context for template rendering
                info(`Fast path for ${filename}: trivial diff, minimal context`);
                // Provide minimal context for template rendering (avoid literal $file_content)
                const { context: minimalContext } = buildMinimalContext(fileContent, patches);
                ins.fileContent = trimContext(minimalContext, 1000); // Small context for trivial diffs
=======
                // Fast path: send ONLY diff, no context
                info(`Fast path for ${filename}: trivial diff, no context needed`);
                ins.fileContent = ''; // No context for trivial diffs
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
            }
            else {
                // Standard path: minimal context with dynamic window
                const { context: minimalContext } = buildMinimalContext(fileContent, patches);
                ins.fileContent = trimContext(minimalContext, MAX_PROMPT_TOKENS);
            }
            const batches = [];
            let currentBatch = [];
            let currentBatchTokens = 0;
            const baseTokens = (0, tokenizer_1.getTokenCount)(prompts.renderReviewFileDiff(ins));
            for (const patch of patches) {
                const patchTokens = (0, tokenizer_1.getTokenCount)(patch[2]);
                // If a single patch is too big, we still try to review it (it will be truncated by Bot)
                if (currentBatchTokens + patchTokens >
                    options.heavyTokenLimits.requestTokens - baseTokens &&
                    currentBatch.length > 0) {
                    batches.push(currentBatch);
                    currentBatch = [];
                    currentBatchTokens = 0;
                }
                currentBatch.push(patch);
                currentBatchTokens += patchTokens;
            }
            if (currentBatch.length > 0) {
                batches.push(currentBatch);
            }
            let lastIds = {};
            for (const [batchIndex, batch] of batches.entries()) {
                if (batches.length > 1) {
                    info(`Reviewing batch ${batchIndex + 1} / ${batches.length} for ${filename}`);
                }
                const batchIns = ins.clone();
                batchIns.patches = '';
                for (const [startLine, endLine, patch] of batch) {
                    if (exports.context.payload.pull_request == null)
                        continue;
                    let commentChain = '';
                    const prNumber = getSafePRNumber(exports.context);
                    if (prNumber === null) {
                        warning('Cannot determine PR number for comment chain, skipping');
                        continue;
                    }
                    try {
                        commentChain = await commenter.getCommentChainsWithinRange(prNumber, filename, startLine, endLine, commenter_1.COMMENT_REPLY_TAG);
                    }
                    catch (e) { }
                    batchIns.patches += `\n${patch}\n`;
                    if (commentChain !== '') {
                        batchIns.patches += `\n---comment_chains---\n\`\`\`\n${commentChain}\n\`\`\`\n`;
                    }
                    batchIns.patches += `\n---end_change_section---\n`;
                }
                // perform review for this batch
                try {
                    // OPTIMIZATION: Use selectedBot from model routing
                    const [response, newIds] = await selectedBot.chat(prompts.renderReviewFileDiff(batchIns), lastIds);
                    lastIds = newIds; // Maintain conversation context between batches
                    if (response === '') {
                        info(`review: nothing obtained from AI for batch ${batchIndex + 1}`);
                        continue;
                    }
                    // OPTIMIZATION: Cache successful response
                    if (batches.length === 1) {
                        setCachedResponse(cacheKey, response);
                    }
                    const reviews = parseReview(response, batch, options.debug);
                    // FALLBACK: If parsing returned empty but response isn't LGTM, submit raw comment
                    if (reviews.length === 0 && response.trim().length > 0) {
                        const normalizedResponse = response.trim().toLowerCase();
                        const isLGTM = normalizedResponse === 'lgtm' ||
                            normalizedResponse.includes('lgtm!') ||
                            normalizedResponse.includes('no issues') ||
                            normalizedResponse.includes('looks good');
                        if (!isLGTM) {
                            warning(`Parser returned no reviews for ${filename}, submitting raw response as general comment`);
                            recordParserMetric('rawFallback', 'low');
                            // Format raw response for clean UX (truncate, filter empty lines)
                            const formattedResponse = formatRawResponse(response, 10);
                            info(`RAW FALLBACK RESPONSE: ${formattedResponse.substring(0, 200)}...`);
                            // Submit as general file-level comment
                            try {
                                if (exports.context.payload.pull_request) {
                                    // Use first patch line as anchor point
                                    const [firstPatchStart, firstPatchEnd] = batch[0] || [1, 1];
                                    await commenter.bufferReviewComment(filename, firstPatchStart, firstPatchEnd, `**AI Review (Unparsed):**\n\n${formattedResponse}\n\n> _Note: This review could not be structured. Confidence: **LOW**_`, undefined, undefined, undefined);
                                    reviewCount += 1;
                                }
                            }
                            catch (e) {
                                warning(`Failed to submit raw comment: ${e}`);
                            }
                        }
                    }
                    for (const review of reviews) {
                        // CI Feedback Loop: If remedy is provided, try to lint it
                        // --- AGENTIC REMEDY LOOP (Self-Correction) ---
                        let currentRemedy = review.remedy;
                        if (currentRemedy) {
                            const cacheKey = getFixCacheKey(filename, review.startLine, review.endLine, currentRemedy);
                            // Skip if this fix has already failed before (check TTL)
                            if (failedFixCache.has(cacheKey) &&
                                Date.now() - (failedFixCache.get(cacheKey) || 0) < CACHE_TTL_MS) {
                                info(`Skipping previously failed fix for ${filename}:${review.startLine}-${review.endLine}`);
                                delete review.remedy;
                            }
                            else {
                                // Remove expired entry if present
                                if (failedFixCache.has(cacheKey)) {
                                    failedFixCache.delete(cacheKey);
                                }
                                let agentRetries = 0;
                                const maxAgentRetries = 2; // Reduced from 3 to limit token usage
                                let isVerified = false;
                                let lastError = '';
                                let validationResult = { valid: false, confidence: 'failed' };
                                // OPTIMIZATION: Validation caching
                                const validationCacheKey = getFixCacheKey(filename, review.startLine, review.endLine, currentRemedy);
                                const cachedValidation = getCachedValidation(validationCacheKey);
                                if (cachedValidation) {
                                    info(`Validation cache hit for remedy in ${filename}`);
                                    isVerified = cachedValidation.valid;
                                    if (!isVerified) {
                                        lastError =
                                            cachedValidation.error || 'Cached validation failed';
                                    }
                                }
                                while (agentRetries < maxAgentRetries && !isVerified) {
                                    // Get original file content for full-context validation
                                    let originalContent = fileContent;
                                    if (!originalContent) {
                                        try {
                                            const contents = await octokit_1.octokit.repos.getContent({
                                                owner: exports.repo.owner,
                                                repo: exports.repo.repo,
                                                path: filename,
                                                ref: exports.context.payload.pull_request?.base?.sha || 'HEAD'
                                            });
                                            if (!Array.isArray(contents.data) &&
                                                contents.data.type === 'file' &&
                                                contents.data.content) {
                                                originalContent = Buffer.from(contents.data.content, 'base64').toString();
                                            }
                                        }
                                        catch (e) {
                                            info(`Could not fetch original content for ${filename}, using diff context only`);
                                        }
                                    }
                                    const feedback = await runCIFeedback(filename, currentRemedy, review.startLine, review.endLine, project, originalContent);
                                    // Run CI feedback and AST validation
                                    if (feedback === '' || !feedback.includes('❌')) {
                                        // Validate against full file context if available
                                        validationResult = validateRemedyAST(filename, currentRemedy, project, originalContent, review.startLine, review.endLine);
                                        // Cache the validation result (include confidence)
                                        setCachedValidation(validationCacheKey, validationResult.valid, validationResult.error);
                                        isVerified = validationResult.valid;
                                        review.validationConfidence =
                                            validationResult.confidence;
                                        if (!isVerified) {
                                            lastError =
                                                validationResult.error || 'AST validation failed';
                                        }
                                    }
                                    else {
                                        lastError = feedback;
                                    }
                                    if (!isVerified && agentRetries < maxAgentRetries - 1) {
                                        agentRetries++;
                                        info(`Agent Retrying Remedy for ${filename} (Attempt ${agentRetries + 1}/${maxAgentRetries})...`);
                                        // Re-prompt for fix with error context
                                        const [retryResponse] = await heavyBot.chat(prompts.renderFixSuggestion(ins, currentRemedy, lastError), {});
                                        // B3 Fix: use `batch` not `patches` so line mapping is correct
                                        const { remedy: newRemedy } = parseReview(retryResponse, batch, options.debug)[0] || {};
                                        if (newRemedy) {
                                            currentRemedy = newRemedy;
                                        }
                                        else {
                                            break; // If AI stops providing remedy blocks, stop
                                        }
                                    }
                                    else {
                                        break; // Max retries or success
                                    }
                                }
                                if (!isVerified) {
                                    // Cache the failed fix with timestamp to enable TTL eviction
                                    failedFixCache.set(cacheKey, Date.now());
                                    warning(`Remedy for ${filename} could not be auto-verified after ${agentRetries + 1} attempts: ${lastError}. Converting to suggestion.`);
                                    review.remedyUnverified = true;
                                    review.remedyError = lastError;
                                }
                                else {
                                    // Store the working version with merged content for PR creation
                                    ;
                                    review.remedy = currentRemedy;
                                    if (validationResult.mergedContent) {
                                        ;
                                        review.verifiedMergedContent =
                                            validationResult.mergedContent;
                                    }
                                }
                            }
                            // If remedy exists and passed, collect it
                            const finalRemedy = review.remedy;
                            if (finalRemedy) {
                                // Collision Detection
                                const hasCollision = verifiedSuggestions.some(s => s.filename === filename &&
                                    ((review.startLine >= s.startLine &&
                                        review.startLine <= s.endLine) ||
                                        (review.endLine >= s.startLine &&
                                            review.endLine <= s.endLine)));
                                if (!hasCollision) {
                                    verifiedSuggestions.push({
                                        filename,
                                        startLine: review.startLine,
                                        endLine: review.endLine,
                                        suggestion: finalRemedy,
                                        astValid: !review.remedyUnverified
                                    });
                                }
                            }
                        }
                        // =============================================================================
                        // SEMANTIC CONFIDENCE SCORING & ACTIONS
                        // =============================================================================
                        // Extract LLM confidence signal from response
                        const llmConfidence = extractLLMConfidence(review.comment);
                        // Calculate semantic confidence combining all signals
                        const parserConfidence = review.confidence || 'medium';
                        const hasRemedy = !!review.remedy;
                        const astValid = !review.remedyUnverified;
                        const hasReviewIndicators = /\b(bug|issue|error|fix|problem|warning|critical|major|minor)\b/i.test(review.comment);
                        const semanticConfidence = calculateSemanticConfidence(parserConfidence, llmConfidence, hasRemedy, astValid, hasReviewIndicators);
                        // Record confidence metric
                        recordParserMetric('strictParse', semanticConfidence);
                        // CONFIDENCE-BASED ACTION: Handle low confidence reviews
                        if (isCommentOnly(semanticConfidence)) {
                            info(`Low confidence review for ${filename} - converting to collapsed suggestion`);
                            recordConfidenceAction('commentOnly');
                            // Mark as collapsed suggestion instead of skipping
                            review.isCollapsed = true;
                            review.label = '⚪ Low Confidence Suggestion';
                            review.confidence = 'low';
                            review.autoPREligible = false;
                        }
                        else {
                            // CONFIDENCE-BASED ACTION: Check auto-PR eligibility with size guard
                            let eligibleForAutoPR = isAutoPREligible(semanticConfidence, hasRemedy, astValid);
                            // AUTO-PR SAFETY: Check change size
                            if (eligibleForAutoPR) {
                                const changeLines = review.endLine - review.startLine + 1;
                                if (changeLines > MAX_AUTO_PR_LINES) {
                                    eligibleForAutoPR = false;
                                    review.autoPREligible = false;
                                    review.reason = `Change too large for safe auto-PR (${changeLines} > ${MAX_AUTO_PR_LINES} lines)`;
                                    info(`Auto-PR blocked for ${filename}: change size ${changeLines} exceeds limit ${MAX_AUTO_PR_LINES}`);
                                }
                                else {
                                    info(`Review eligible for auto-PR: ${filename} (confidence: ${semanticConfidence}, size: ${changeLines} lines)`);
                                    recordConfidenceAction('autoPR');
                                    review.autoPREligible = true;
                                }
                            }
                        }
                        // =============================================================================
                        // IMPACT AWARENESS: Add downstream impact info to comment
                        // =============================================================================
                        let enhancedComment = review.comment;
                        // Add confidence badge
                        enhancedComment = `**Confidence: ${semanticConfidence.toUpperCase()}** | ${enhancedComment}`;
                        // Add impact warning for high-severity issues
                        if (semanticConfidence === 'high' && hasReviewIndicators) {
                            const severityMatch = review.comment.match(/\b(critical|severe|security|bug|error)\b/i);
                            if (severityMatch) {
                                enhancedComment += `\n\n> ⚠️ **Impact Warning:** This ${severityMatch[0].toLowerCase()} may affect production stability or security. Prioritize fixing.`;
                            }
                        }
                        // Add remedy status
                        if (hasRemedy) {
                            if (review.remedyUnverified) {
                                enhancedComment += `\n\n> ⚠️ **Suggested fix requires manual review** (AST validation failed: ${review.remedyError || 'Unknown error'})`;
                            }
                            else if (astValid) {
                                enhancedComment += `\n\n> ✅ **Verified fix available** (${review.autoPREligible
                                    ? 'Eligible for auto-PR'
                                    : 'Apply manually'})`;
                            }
                        }
                        // check for LGTM
                        if (!options.reviewCommentLGTM &&
                            (review.comment.includes('LGTM') ||
                                review.comment.includes('looks good to me'))) {
                            lgtmCount += 1;
                            continue;
                        }
                        if (exports.context.payload.pull_request == null) {
                            warning('No pull request found, skipping.');
                            continue;
                        }
                        try {
                            reviewCount += 1;
                            // Extract remedy and validation status for beautiful formatting
                            const remedy = review.remedy;
                            const astValid = !review.remedyUnverified;
                            const validationConfidence = review.validationConfidence;
                            // TRUST: Validate line numbers against actual patch hunks
                            const isValidRange = validateLineRange(review.startLine, review.endLine, batch);
                            // Extract original code for diff display
                            const originalCode = extractOriginalCode(fileContent, review.startLine, review.endLine);
                            if (!isValidRange) {
                                warning(`⚠️ Invalid line range ${review.startLine}-${review.endLine} for ${filename}, falling back to file-level comment`);
                                // Use first patch as anchor
                                const [firstPatchStart, firstPatchEnd] = batch[0] || [1, 1];
                                await commenter.bufferReviewComment(filename, firstPatchStart, firstPatchEnd, `**${enhancedComment.substring(0, 100)}...**\n\n> _Note: Original line numbers were out of patch range. Review attached to nearest valid location._`, astValid, remedy, validationConfidence, originalCode);
                            }
                            else {
                                await commenter.bufferReviewComment(filename, review.startLine, review.endLine, enhancedComment, astValid, remedy, validationConfidence, originalCode);
                            }
                        }
                        catch (e) {
                            reviewsFailed.push(`${filename} comment failed (${e})`);
                        }
                    }
                }
                catch (e) {
                    warning(`Failed to review: ${e}, skipping. backtrace: ${e.stack}`);
                    reviewsFailed.push(`${filename} (${e})`);
                }
            }
        };
        const reviewPromises = [];
        for (const [filename, fileContent, , patches] of filesAndChangesReview) {
            if (options.maxFiles <= 0 || reviewPromises.length < options.maxFiles) {
                reviewPromises.push(aiConcurrencyLimit(async () => {
                    await doReview(filename, fileContent, patches, project, verifiedSuggestions);
                }));
            }
            else {
                skippedFiles.push(filename);
            }
        }
        await Promise.all(reviewPromises);
        // REMOVED: Automatic auto-fix PR creation
        // Auto-fix PRs are now only created via explicit !prix fix command
        // See: https://github.com/.../prix-ai/issues/XXX
        statusMsg += `
${reviewsFailed.length > 0
            ? `<details>
<summary>Files not reviewed due to errors (${reviewsFailed.length})</summary>

* ${reviewsFailed.join('\n* ')}

</details>
`
            : ''}
${reviewsSkipped.length > 0
            ? `<details>
<summary>Files skipped from review due to trivial changes (${reviewsSkipped.length})</summary>

* ${reviewsSkipped.join('\n* ')}

</details>
`
            : ''}
### ⚠️ Issues detected: ${reviewCount > 0 ? reviewCount : 'None'}

${reviewCount > 0
            ? `- ${reviewCount} ${reviewCount === 1 ? 'issue' : 'issues'} need attention`
            : '- No issues found'}
${lgtmCount > 0
            ? `- ${lgtmCount} file${lgtmCount === 1 ? '' : 's'} look good`
            : ''}

---

${reviewCount > 0
            ? `### 🛠 Fix all issues instantly

${filesAndChanges
                .slice(0, 5)
                .map(([filename]) => `- \`${filename}\``)
                .join('\n')}

${verifiedSuggestions.length > 0
                ? `
<details>
<summary>📋 Master Fix Prompt - Apply all ${verifiedSuggestions.length} change${verifiedSuggestions.length === 1 ? '' : 's'}</summary>

#### 🤖 Master Fix Prompt (Copy & Paste to AI)
\`\`\`text
I need you to apply the following ${verifiedSuggestions.length} fixes to the codebase:

${verifiedSuggestions
                    .map((s, i) => `[FIX ${i + 1}]
File: ${s.filename}
Lines: ${s.startLine}-${s.endLine}
Replacement Code:
${s.suggestion}

---`)
                    .join('\n\n')}

Please apply these changes exactly as shown above.
\`\`\`

---

**To apply all fixes:**
1. Click the auto-fix PR link below, OR
2. Copy and paste the Master Fix Prompt above into your AI assistant.

</details>
`
                : ''}
---

`
            : ''}### 📂 Files affected
${filesAndChanges.map(([filename]) => `- \`${filename}\``).join('\n')}

---
`;
        // add existing_commit_ids_block with latest head sha
        statusMsg += `\n${commenter.addReviewedCommitId(existingCommitIdsBlock, exports.context.payload.pull_request.head.sha)}`;
        // post the review (summary + comments)
        // Add dynamic CTA based on auto-fix quota
        const repoFullName = `${exports.context.payload.repository.owner.login}/${exports.context.payload.repository.name}`;
        const tier = 'base'; // Default tier, will be fetched from DB in production
        if ((0, auto_fix_quota_1.hasAutoFixQuota)(repoFullName, tier)) {
            statusMsg += `\n\n---\n\n💡 Use \`!prix fix\` to automatically generate fixes for the issues above.`;
        }
        else {
            statusMsg += `\n\n---\n\n⚡ Auto fix limit reached. Upgrade your plan to continue using automated PR fixes.`;
        }
        const prNumber = getSafePRNumber(exports.context);
        if (prNumber === null) {
            error('Cannot determine PR number for review submission');
            return;
        }
<<<<<<< HEAD
        // Handle empty review case - post professional "No issues" message
        if (reviewCount === 0) {
            const reviewedFiles = filesAndChanges.map(([filename]) => `- \`${filename}\``).join('\n');
            const skippedGenerated = reviewsSkipped.length > 0
                ? `\n\nSkipped generated files:\n${reviewsSkipped.map(f => `- ${f}`).join('\n')}`
                : '';
            const noIssuesMsg = `## 🤖 PRIX AI Review

✅ No significant issues detected in reviewed source files.

Reviewed:
${reviewedFiles}${skippedGenerated}

The current changes appear safe and production-ready based on static analysis.

---

💡 Fixed or reviewed by PRIX AI
🚀 https://prixai.xyz`;
            await commenter.submitReview(prNumber, commits[commits.length - 1].sha, noIssuesMsg);
            return;
        }
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        await commenter.submitReview(prNumber, commits[commits.length - 1].sha, statusMsg);
    }
};
exports.codeReview = codeReview;
const splitPatch = (patch) => {
    if (patch == null) {
        return [];
    }
    const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@).*$/gm;
    const result = [];
    let last = -1;
    let match;
    while ((match = pattern.exec(patch)) !== null) {
        if (last === -1) {
            last = match.index;
        }
        else {
            result.push(patch.substring(last, match.index));
            last = match.index;
        }
    }
    if (last !== -1) {
        result.push(patch.substring(last));
    }
    return result;
};
const patchStartEndLine = (patch) => {
    const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@)/gm;
    const match = pattern.exec(patch);
    if (match != null) {
        const oldBegin = parseInt(match[2]);
        const oldDiff = parseInt(match[3]);
        const newBegin = parseInt(match[4]);
        const newDiff = parseInt(match[5]);
        return {
            oldHunk: {
                startLine: oldBegin,
                endLine: oldBegin + oldDiff - 1
            },
            newHunk: {
                startLine: newBegin,
                endLine: newBegin + newDiff - 1
            }
        };
    }
    else {
        return null;
    }
};
const parsePatch = (patch) => {
    const hunkInfo = patchStartEndLine(patch);
    if (hunkInfo == null) {
        return null;
    }
    const oldHunkLines = [];
    const newHunkLines = [];
    let newLine = hunkInfo.newHunk.startLine;
    const lines = patch.split('\n').slice(1); // Skip the @@ line
    // Remove the last line if it's empty
    if (lines[lines.length - 1] === '') {
        lines.pop();
    }
    // Skip annotations for the first 3 and last 3 lines
    const skipStart = 3;
    const skipEnd = 3;
    let currentLine = 0;
    const removalOnly = !lines.some(line => line.startsWith('+'));
    for (const line of lines) {
        currentLine++;
        if (line.startsWith('-')) {
            oldHunkLines.push(`${line.substring(1)}`);
        }
        else if (line.startsWith('+')) {
            newHunkLines.push(`${newLine}: ${line.substring(1)}`);
            newLine++;
        }
        else {
            // context line
            oldHunkLines.push(`${line}`);
            if (removalOnly ||
                (currentLine > skipStart && currentLine <= lines.length - skipEnd)) {
                newHunkLines.push(`${newLine}: ${line}`);
            }
            else {
                newHunkLines.push(`${line}`);
            }
            newLine++;
        }
    }
    return {
        oldHunk: oldHunkLines.join('\n'),
        newHunk: newHunkLines.join('\n')
    };
};
// =============================================================================
// RAW RESPONSE FORMATTING
// =============================================================================
/**
 * Format raw LLM response for clean UX
 * - Removes empty lines
 * - Truncates to max lines
 * - Adds visual indicator
 */
const formatRawResponse = (response, maxLines = 10) => {
    const lines = response
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
        .slice(0, maxLines);
    if (response.split('\n').filter(l => l.trim()).length > maxLines) {
        lines.push('... (truncated)');
    }
    return lines.join('\n');
};
/**
<<<<<<< HEAD
 * Parse AI review response using STRUCTURED OUTPUTS
 * Uses JSON schema validation with fallback to legacy regex parsing
=======
 * Parse AI review response into structured reviews
 * TOLERANT: Handles multiple formats, has fallback parsing, tracks confidence
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
 */
function parseReview(response, patches, debug = false) {
    // DEBUG: Always log raw response for troubleshooting
    info(`RAW AI RESPONSE:\n${response.substring(0, 2000)}${response.length > 2000 ? '...' : ''}`);
    // Handle LGTM/no-issues case
    const normalizedResponse = response.trim().toLowerCase();
    if (normalizedResponse === 'lgtm' ||
        normalizedResponse.includes('lgtm!') ||
        normalizedResponse.includes('no issues') ||
        normalizedResponse.includes('looks good') ||
        response.trim() === '') {
        info('Parser: No issues found (LGTM or empty)');
        recordParserMetric(normalizedResponse.includes('lgtm') ? 'lgtm' : 'empty');
        return [];
    }
<<<<<<< HEAD
    // Try structured JSON parsing first
    const structuredResult = (0, schemas_1.parseStructuredResponse)(response);
    if (structuredResult.success && structuredResult.data) {
        info('Parser: Structured JSON parsing successful');
        recordParserMetric('strictParse', structuredResult.data.confidence >= 0.8 ? 'high' : 'medium');
        const reviews = [];
        for (const issue of structuredResult.data.issues) {
            // Map line numbers to patches
            let startLine = issue.startLine;
            let endLine = issue.endLine;
            let bestPatchStartLine = -1;
            let bestPatchEndLine = -1;
            let maxIntersection = 0;
            let withinPatch = false;
            for (const [patchStart, patchEnd] of patches) {
                const intersectionStart = Math.max(startLine, patchStart);
                const intersectionEnd = Math.min(endLine, patchEnd);
                const intersectionLength = Math.max(0, intersectionEnd - intersectionStart + 1);
                if (intersectionLength > maxIntersection) {
                    maxIntersection = intersectionLength;
                    bestPatchStartLine = patchStart;
                    bestPatchEndLine = patchEnd;
                    withinPatch = intersectionLength === endLine - startLine + 1;
                }
                if (withinPatch)
                    break;
            }
            if (!withinPatch && bestPatchStartLine !== -1) {
                startLine = bestPatchStartLine;
                endLine = bestPatchEndLine;
            }
            else if (!withinPatch) {
                info(`Skipping issue outside patch: lines ${startLine}-${endLine}`);
                continue;
            }
            // Build review from structured issue
            const review = {
                startLine,
                endLine,
                comment: (0, schemas_1.renderReviewComment)(issue, { astValid: true, remedy: issue.fix }),
                confidence: issue.confidence >= 0.8 ? 'high' : issue.confidence >= 0.5 ? 'medium' : 'low'
            };
            if (issue.fix) {
                review.remedy = issue.fix;
            }
            reviews.push(review);
            info(`Stored structured issue: ${issue.title} (${issue.severity})`);
        }
        const summary = `Parser: Extracted ${reviews.length} structured review(s)`;
        info(summary);
        return reviews;
    }
    // Fallback to legacy regex parsing if structured parsing fails
    info('Parser: Structured parsing failed, falling back to legacy regex');
    return parseReviewLegacy(response, patches, debug);
}
/**
 * Legacy regex-based parsing as fallback
 */
function parseReviewLegacy(response, patches, debug = false) {
    const reviews = [];
    const lines = response.split('\n');
=======
    const reviews = [];
    response = sanitizeResponse(response.trim());
    const lines = response.split('\n');
    // TOLERANT REGEX: Allow content after line range
    // Matches: "22-25:", "22-25: something", "Line 22-25: issue", "Lines 22-25 - issue"
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    const lineNumberRangeRegex = /(?:^|\s)(?:[Ll]ines?\s*)?(\d+)[-\s]+(\d+)[:\-\s]*/;
    const singleLineRegex = /(?:^|\s)(?:[Ll]ine\s*)?(\d+)[:\-\s]+/;
    const commentSeparator = '---';
    let currentStartLine = null;
    let currentEndLine = null;
    let currentComment = '';
<<<<<<< HEAD
=======
    // Track if we used strict or fallback parsing
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    let usedStrictParsing = false;
    function storeReview(confidence = 'medium') {
        if (currentStartLine !== null && currentEndLine !== null) {
            const review = {
                startLine: currentStartLine,
                endLine: currentEndLine,
                comment: currentComment,
                confidence
            };
            let withinPatch = false;
            let bestPatchStartLine = -1;
            let bestPatchEndLine = -1;
            let maxIntersection = 0;
            for (const [startLine, endLine] of patches) {
                const intersectionStart = Math.max(review.startLine, startLine);
                const intersectionEnd = Math.min(review.endLine, endLine);
                const intersectionLength = Math.max(0, intersectionEnd - intersectionStart + 1);
                if (intersectionLength > maxIntersection) {
                    maxIntersection = intersectionLength;
                    bestPatchStartLine = startLine;
                    bestPatchEndLine = endLine;
<<<<<<< HEAD
                    withinPatch = intersectionLength === review.endLine - review.startLine + 1;
=======
                    withinPatch =
                        intersectionLength === review.endLine - review.startLine + 1;
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
                }
                if (withinPatch)
                    break;
            }
            if (!withinPatch) {
                if (bestPatchStartLine !== -1 && bestPatchEndLine !== -1) {
                    review.comment = `> 💡 Related to nearby change (original lines ${review.startLine}–${review.endLine})\n\n${review.comment}`;
                    review.startLine = bestPatchStartLine;
                    review.endLine = bestPatchEndLine;
                }
                else {
<<<<<<< HEAD
                    info(`Skipping review outside patch: lines ${review.startLine}-${review.endLine}`);
                    return;
                }
            }
            reviews.push(review);
            info(`Stored legacy comment for line range ${currentStartLine}-${currentEndLine}`);
        }
    }
    for (const line of lines) {
        let lineNumberRangeMatch = line.match(lineNumberRangeRegex);
=======
                    // Skip commenting outside patch if no overlap found
                    info(`Skipping review outside patch: lines ${review.startLine}-${review.endLine}`);
                    return; // Skip this review, don't add to reviews array
                }
            }
            reviews.push(review);
            info(`Stored comment for line range ${currentStartLine}-${currentEndLine} (confidence: ${confidence}): ${currentComment.trim()}`);
        }
    }
    function sanitizeCodeBlock(comment, codeBlockLabel) {
        const codeBlockStart = `\`\`\`${codeBlockLabel}`;
        const codeBlockEnd = '```';
        const lineNumberRegex = /^ *(\d+): /gm;
        let codeBlockStartIndex = comment.indexOf(codeBlockStart);
        while (codeBlockStartIndex !== -1) {
            const codeBlockEndIndex = comment.indexOf(codeBlockEnd, codeBlockStartIndex + codeBlockStart.length);
            if (codeBlockEndIndex === -1)
                break;
            const codeBlock = comment.substring(codeBlockStartIndex + codeBlockStart.length, codeBlockEndIndex);
            const sanitizedBlock = codeBlock.replace(lineNumberRegex, '');
            comment =
                comment.slice(0, codeBlockStartIndex + codeBlockStart.length) +
                    sanitizedBlock +
                    comment.slice(codeBlockEndIndex);
            codeBlockStartIndex = comment.indexOf(codeBlockStart, codeBlockStartIndex +
                codeBlockStart.length +
                sanitizedBlock.length +
                codeBlockEnd.length);
        }
        return comment;
    }
    function extractRemedy(comment) {
        const remedyStart = '```suggestion';
        const remedyEnd = '```';
        const startIndex = comment.indexOf(remedyStart);
        if (startIndex === -1)
            return { sanitizedComment: comment, remedy: null };
        const endIndex = comment.indexOf(remedyEnd, startIndex + remedyStart.length);
        if (endIndex === -1)
            return { sanitizedComment: comment, remedy: null };
        const remedy = comment
            .substring(startIndex + remedyStart.length, endIndex)
            .trim();
        // For unified comments, we KEEP the suggestion in the comment body
        // but we still return it separately so the autonomous PR flow can use it.
        return { sanitizedComment: comment, remedy };
    }
    function sanitizeResponse(comment) {
        comment = sanitizeCodeBlock(comment, 'suggestion');
        comment = sanitizeCodeBlock(comment, 'diff');
        return comment;
    }
    for (const line of lines) {
        // Try line range first (e.g., "22-25:")
        let lineNumberRangeMatch = line.match(lineNumberRangeRegex);
        // Fallback: try single line (e.g., "Line 22:")
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        if (!lineNumberRangeMatch) {
            const singleLineMatch = line.match(singleLineRegex);
            if (singleLineMatch) {
                const lineNum = parseInt(singleLineMatch[1], 10);
<<<<<<< HEAD
                lineNumberRangeMatch = [line, lineNum.toString(), lineNum.toString()];
=======
                lineNumberRangeMatch = [
                    line,
                    lineNum.toString(),
                    lineNum.toString()
                ];
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
            }
        }
        if (lineNumberRangeMatch != null) {
            usedStrictParsing = true;
            storeReview('high');
            currentStartLine = parseInt(lineNumberRangeMatch[1], 10);
            currentEndLine = parseInt(lineNumberRangeMatch[2], 10);
<<<<<<< HEAD
            const lineContent = line.substring(lineNumberRangeMatch[0].length).trim();
            currentComment = lineContent ? lineContent + '\n' : '';
=======
            // Capture any text after the line range as part of the comment
            const lineContent = line.substring(lineNumberRangeMatch[0].length).trim();
            currentComment = lineContent ? lineContent + '\n' : '';
            if (debug) {
                info(`Found line number range: ${currentStartLine}-${currentEndLine}`);
            }
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
            continue;
        }
        if (line.trim() === commentSeparator) {
            storeReview(usedStrictParsing ? 'high' : 'medium');
            currentStartLine = null;
            currentEndLine = null;
            currentComment = '';
            continue;
        }
        if (currentStartLine !== null && currentEndLine !== null) {
            currentComment += line + '\n';
        }
    }
    storeReview(usedStrictParsing ? 'high' : 'medium');
<<<<<<< HEAD
    if (reviews.length > 0) {
        recordParserMetric('fallbackParse', 'medium');
    }
    // Safe fallback for unparsed responses
    if (reviews.length === 0 && response.trim().length > 0) {
        const hasReviewIndicators = /\b(bug|issue|error|fix|problem|warning|critical|major|minor)\b/i.test(response);
        if (hasReviewIndicators && patches.length > 0) {
            const [firstPatchStart, firstPatchEnd] = patches[0];
=======
    // Track metrics for strict parsing
    if (reviews.length > 0) {
        recordParserMetric('strictParse', 'high');
    }
    // SAFER FALLBACK: Only create review if we have structured content
    // Don't guess line numbers - attach to first patch if available
    if (reviews.length === 0 && response.trim().length > 0) {
        info('Parser: Strict parsing found no reviews, attempting safe fallback...');
        // SAFER: Only use fallback if response looks like a review (has keywords)
        const hasReviewIndicators = /\b(bug|issue|error|fix|problem|warning|critical|major|minor)\b/i.test(response);
        if (hasReviewIndicators && patches.length > 0) {
            // Attach to first patch - safer than guessing
            const [firstPatchStart, firstPatchEnd] = patches[0];
            info(`Parser: Safe fallback created review at patch lines ${firstPatchStart}-${firstPatchEnd}`);
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
            reviews.push({
                startLine: firstPatchStart,
                endLine: firstPatchEnd,
                comment: response.trim(),
                confidence: 'medium'
            });
<<<<<<< HEAD
            recordParserMetric('rawFallback', 'low');
        }
    }
    const summary = `Parser: Legacy fallback extracted ${reviews.length} review(s)`;
=======
            recordParserMetric('fallbackParse', 'medium');
        }
    }
    // Extract remedy from each review
    for (const review of reviews) {
        const { sanitizedComment, remedy } = extractRemedy(review.comment);
        review.comment = sanitizedComment;
        if (remedy) {
            ;
            review.remedy = remedy;
        }
    }
    const summary = `Parser: Extracted ${reviews.length} review(s) - Stats: strict=${dailyStats.strictParse}, fallback=${dailyStats.fallbackParse}, raw=${dailyStats.rawFallback}, LGTM=${dailyStats.lgtm}, empty=${dailyStats.empty}`;
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    info(summary);
    return reviews;
}
/**
 * Apply a fix/remedy to the original file content at the specified location.
 * Returns the full modified file content.
 */
const applyFixToFile = (originalContent, fix, startLine, endLine) => {
    const lines = originalContent.split('\n');
    const startIndex = Math.max(0, startLine - 1);
    const endIndex = Math.min(lines.length - 1, endLine - 1);
    // Normalize fix: handle multi-line fixes
    const fixLines = fix.split('\n');
    // Replace the specified range with the fix
    const before = lines.slice(0, startIndex);
    const after = lines.slice(endIndex + 1);
    return [...before, ...fixLines, ...after].join('\n');
};
/**
 * Extract original code lines for diff display in review comments.
 */
const extractOriginalCode = (fileContent, startLine, endLine) => {
    if (!fileContent)
        return '';
    const lines = fileContent.split('\n');
    const startIndex = Math.max(0, startLine - 1);
    const endIndex = Math.min(lines.length, endLine);
    return lines.slice(startIndex, endIndex).join('\n');
};
/**
 * Safely extracts diagnostic code with guards against undefined
 */
const safeGetDiagnosticCode = (diagnostic) => {
    if (!diagnostic || typeof diagnostic !== 'object')
        return null;
    try {
        const code = diagnostic.getCode?.();
        return typeof code === 'number' ? code : null;
    }
    catch {
        return null;
    }
};
/**
 * Safely extracts diagnostic message with guards
 */
const safeGetDiagnosticMessage = (diagnostic) => {
    if (!diagnostic || typeof diagnostic !== 'object')
        return 'Unknown error';
    try {
        const msg = diagnostic.getMessageText?.();
        return typeof msg === 'string' ? msg : 'Unknown error';
    }
    catch {
        return 'Unknown error';
    }
};
/**
 * Validates a remedy by applying it to the full file and running TypeScript diagnostics.
 * This prevents false positives from variables defined outside the snippet.
 * Includes safe guards against AST crashes and multi-language support.
 */
const validateRemedyAST = (filename, remedyCode, project, originalContent, startLine, endLine) => {
    const ext = path.extname(filename).toLowerCase();
    // Multi-language support: Python
    if (ext === '.py') {
        return validatePythonRemedy(remedyCode, originalContent, startLine, endLine);
    }
    // Multi-language support: JavaScript/TypeScript (ts-morph)
    if (!['.ts', '.js', '.tsx', '.jsx'].includes(ext)) {
        // For other files, do basic structural validation
        return validateGenericRemedy(remedyCode, originalContent, startLine, endLine);
    }
    // STRATEGY: Always prefer full-file validation for accurate context
    if (originalContent && startLine !== undefined && endLine !== undefined) {
        return validateFullFileAST(filename, remedyCode, project, originalContent, startLine, endLine);
    }
    // Fallback: snippet-only validation (lower confidence)
    return validateSnippetAST(filename, remedyCode, project);
};
/**
 * Full-file validation with ts-morph - HIGHEST CONFIDENCE
 */
const validateFullFileAST = (filename, remedyCode, project, originalContent, startLine, endLine) => {
    const mergedContent = applyFixToFile(originalContent, remedyCode, startLine, endLine);
    const tempFile = `__val_merged_${Date.now()}_${path.basename(filename)}`;
    let mergedSourceFile = null;
    try {
        mergedSourceFile = project.createSourceFile(tempFile, mergedContent, {
            overwrite: true
        });
        // CRITICAL GUARD: Check if source file was created successfully
        if (!mergedSourceFile) {
            return {
                valid: false,
                error: 'Failed to create source file for validation',
                mergedContent,
                confidence: 'failed'
            };
        }
        // Get all diagnostics (syntax + semantic errors)
        const diagnostics = mergedSourceFile.getPreEmitDiagnostics();
        // GUARD: Ensure diagnostics is an array
        if (!Array.isArray(diagnostics)) {
            return { valid: true, mergedContent, confidence: 'strong' };
        }
        // Filter to critical errors only (syntax, not type mismatches from existing code)
        const criticalErrors = [];
        for (const d of diagnostics) {
            const code = safeGetDiagnosticCode(d);
            if (code === null)
                continue;
            // Critical syntax error codes
            const criticalSyntaxCodes = [
                1002, // Unclosed string literal
                1005, // Expected '}' or ')'
                1009, // Trailing comma not allowed
                1014, // Invalid character
                1110, // Type expected
                1126, // Debugger statement
                1160, // Unterminated template literal
                1161, // Unterminated regular expression
                1185, // Merge conflict marker
                1434, // Unexpected keyword or identifier
                1704, // Cannot use JSX unless '--jsx' flag is provided
                1803, // Invalid character
                2304 // Cannot find name (only if in the REMEDY, not context)
            ];
            if (criticalSyntaxCodes.includes(code)) {
                const msg = safeGetDiagnosticMessage(d);
                if (msg)
                    criticalErrors.push(msg);
                if (criticalErrors.length >= 3)
                    break; // Limit to 3 errors
            }
        }
        if (criticalErrors.length > 0) {
            return {
                valid: false,
                error: `Syntax errors: ${criticalErrors.join('; ')}`,
                mergedContent,
                confidence: 'failed'
            };
        }
        // Check for introduced undefined references in the remedy
        const undefinedErrors = [];
        for (const d of diagnostics) {
            const code = safeGetDiagnosticCode(d);
            if (code === 2304) {
                // Cannot find name
                const msg = safeGetDiagnosticMessage(d);
                // Only count if it's in the remedy section (rough heuristic: check line numbers)
                if (msg && !msg.includes('from existing code')) {
                    undefinedErrors.push(msg);
                }
            }
        }
        if (undefinedErrors.length > 0) {
            return {
                valid: false,
                error: `Undefined references introduced: ${undefinedErrors
                    .slice(0, 2)
                    .join('; ')}`,
                mergedContent,
                confidence: 'partial'
            };
        }
        return { valid: true, mergedContent, confidence: 'strong' };
    }
    catch (e) {
        // SAFE FALLBACK: Don't crash on validation errors
        warning(`AST validation exception (guarded): ${e.message}`);
        return {
            valid: false,
            error: `Validation failed safely: ${e.message}`,
            mergedContent,
            confidence: 'failed'
        };
    }
    finally {
        if (mergedSourceFile) {
            try {
                project.removeSourceFile(mergedSourceFile);
            }
            catch (_) { }
        }
    }
};
/**
 * Snippet-only validation - LOWER CONFIDENCE fallback
 */
const validateSnippetAST = (filename, remedyCode, project) => {
    const tempFile = `__val_remedy_${Date.now()}_${path.basename(filename)}`;
    let sourceFile = null;
    try {
        sourceFile = project.createSourceFile(tempFile, remedyCode, {
            overwrite: true
        });
        if (!sourceFile) {
            return {
                valid: false,
                error: 'Failed to create snippet source file',
                confidence: 'failed'
            };
        }
        const diagnostics = sourceFile.getPreEmitDiagnostics();
        if (!Array.isArray(diagnostics)) {
            return { valid: true, confidence: 'partial' }; // Lower confidence without full context
        }
        // Only fail on syntax errors
        const syntaxErrors = [];
        for (const d of diagnostics) {
            const code = safeGetDiagnosticCode(d);
            if (code === null)
                continue;
            const syntaxCodes = [
                1002, 1005, 1009, 1014, 1110, 1126, 1160, 1161, 1185, 1434, 1704, 1803
            ];
            if (syntaxCodes.includes(code)) {
                const msg = safeGetDiagnosticMessage(d);
                if (msg)
                    syntaxErrors.push(msg);
                if (syntaxErrors.length >= 2)
                    break;
            }
        }
        if (syntaxErrors.length > 0) {
            return {
                valid: false,
                error: `Syntax errors: ${syntaxErrors.join('; ')}`,
                confidence: 'failed'
            };
        }
        return { valid: true, confidence: 'partial' }; // Partial confidence without full context
    }
    catch (e) {
        warning(`Snippet validation exception (guarded): ${e.message}`);
        return {
            valid: false,
            error: `Validation failed: ${e.message}`,
            confidence: 'failed'
        };
    }
    finally {
        if (sourceFile) {
            try {
                project.removeSourceFile(sourceFile);
            }
            catch (_) { }
        }
    }
};
/**
 * Python validation using basic syntax checks
 */
const validatePythonRemedy = (remedyCode, originalContent, startLine, endLine) => {
    try {
        // Basic Python syntax validation using indentation and structure checks
        const lines = remedyCode.split('\n');
        const indentStack = [0];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const stripped = line.trim();
            // Skip empty lines and comments
            if (!stripped || stripped.startsWith('#'))
                continue;
            const currentIndent = line.match(/^(\s*)/)?.[1].length || 0;
            const prevIndent = indentStack[indentStack.length - 1];
            // Check for valid indentation
            if (currentIndent > prevIndent) {
                // Check if previous line introduces a block
                const prevLine = lines[i - 1]?.trim() || '';
                const blockStarters = [
                    'if',
                    'else',
                    'elif',
                    'for',
                    'while',
                    'def',
                    'class',
                    'try',
                    'except',
                    'finally',
                    'with'
                ];
                const startsBlock = blockStarters.some(s => prevLine.startsWith(s)) ||
                    prevLine.endsWith(':');
                if (!startsBlock) {
                    return {
                        valid: false,
                        error: `Line ${i + 1}: Invalid indentation increase without block starter`,
                        confidence: 'failed'
                    };
                }
                indentStack.push(currentIndent);
            }
            else if (currentIndent < prevIndent) {
                // Pop indent levels
                while (indentStack.length > 1 &&
                    indentStack[indentStack.length - 1] > currentIndent) {
                    indentStack.pop();
                }
                if (indentStack[indentStack.length - 1] !== currentIndent) {
                    return {
                        valid: false,
                        error: `Line ${i + 1}: Inconsistent indentation (dedent doesn't match any outer level)`,
                        confidence: 'failed'
                    };
                }
            }
            // Check for basic syntax patterns
            if (/\bdef\s+\d/.test(stripped)) {
                return {
                    valid: false,
                    error: `Line ${i + 1}: Invalid function name (cannot start with number)`,
                    confidence: 'failed'
                };
            }
            if (stripped.includes('print ') &&
                !stripped.includes('print(') &&
                !stripped.startsWith('from ')) {
                // Python 2 style print - might be valid in legacy code, just warn
            }
        }
        // Check bracket matching
        const brackets = { '(': ')', '[': ']', '{': '}' };
        const stack = [];
        let inString = null;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            for (let j = 0; j < line.length; j++) {
                const char = line[j];
                const prevChar = j > 0 ? line[j - 1] : '';
                // Handle strings
                if (!inString && (char === '"' || char === "'")) {
                    if (prevChar !== '\\') {
                        inString = char;
                    }
                }
                else if (inString === char && prevChar !== '\\') {
                    inString = null;
                }
                if (!inString) {
                    if (brackets[char]) {
                        stack.push(brackets[char]);
                    }
                    else if (char === ')' || char === ']' || char === '}') {
                        if (stack.length === 0 || stack.pop() !== char) {
                            return {
                                valid: false,
                                error: `Line ${i + 1}: Mismatched bracket '${char}'`,
                                confidence: 'failed'
                            };
                        }
                    }
                }
            }
        }
        if (stack.length > 0) {
            return {
                valid: false,
                error: `Unclosed bracket: '${stack.pop()}'`,
                confidence: 'failed'
            };
        }
        // If we have full context, return merged content
        if (originalContent && startLine !== undefined && endLine !== undefined) {
            const mergedContent = applyFixToFile(originalContent, remedyCode, startLine, endLine);
            return { valid: true, mergedContent, confidence: 'strong' };
        }
        return { valid: true, confidence: 'partial' };
    }
    catch (e) {
        return {
            valid: false,
            error: `Python validation error: ${e.message}`,
            confidence: 'failed'
        };
    }
};
/**
 * Generic validation for other file types
 */
const validateGenericRemedy = (remedyCode, originalContent, startLine, endLine) => {
    // Basic checks for common issues
    const lines = remedyCode.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Check for unmatched brackets
        const openCount = (line.match(/[\[\({]/g) || []).length;
        const closeCount = (line.match(/[\]\)}]/g) || []).length;
        if (Math.abs(openCount - closeCount) > 2) {
            return {
                valid: false,
                error: `Line ${i + 1}: Unmatched brackets detected`,
                confidence: 'partial'
            };
        }
    }
    // Check for common error tokens
    if (/\bded\b/.test(remedyCode)) {
        return {
            valid: false,
            error: "Invalid token 'ded' detected (likely typo)",
            confidence: 'failed'
        };
    }
    if (originalContent && startLine !== undefined && endLine !== undefined) {
        const mergedContent = applyFixToFile(originalContent, remedyCode, startLine, endLine);
        return { valid: true, mergedContent, confidence: 'partial' };
    }
    return { valid: true, confidence: 'partial' };
};
const generateImpactMap = async (filesAndChanges, project) => {
    const impactedModules = {};
    for (const [filename, content] of filesAndChanges) {
        const exports = findExports(filename, content, project);
        for (const exp of exports) {
            try {
                // Deep Static Analysis: Use actual AST references if it's a TS/JS file
                if (filename.endsWith('.ts') || filename.endsWith('.js')) {
                    const sourceFile = project.getSourceFile(filename) ||
                        project.createSourceFile(filename, content, { overwrite: true });
                    const declarations = sourceFile
                        .getDescendantsOfKind(ts_morph_1.SyntaxKind.Identifier)
                        .filter(id => id.getText() === exp);
                    for (const decl of declarations) {
                        const sym = decl.getSymbol();
                        if (sym) {
                            const nodes = sym.getDeclarations();
                            const refs = nodes.length > 0 ? nodes[0].findReferences() || [] : [];
                            for (const refEntry of refs) {
                                for (const ref of refEntry.getReferences()) {
                                    const refPath = ref.getSourceFile().getFilePath();
                                    if (!refPath.includes(filename) &&
                                        !refPath.includes('node_modules')) {
                                        if (!impactedModules[filename])
                                            impactedModules[filename] = {
                                                usages: [],
                                                type: 'AST API/Ref Change'
                                            };
                                        impactedModules[filename].usages.push(refPath);
                                    }
                                }
                            }
                        }
                    }
                }
                else {
                    // Fallback to Grep for other languages
                    // B2 Fix: escape special chars in export name
                    const safeExp = escapeRegex(exp);
                    const grepResult = (0, utils_1.prixExec)(`git grep -lE "import.*${safeExp}|require.*${safeExp}|${safeExp}\\." -- . ${(0, utils_1.quote)(`:(exclude)${filename}`)}`, { encoding: 'utf8' });
                    const usages = grepResult.split('\n').filter(f => f.trim() !== '');
                    if (usages.length > 0) {
                        if (!impactedModules[filename])
                            impactedModules[filename] = {
                                usages: [],
                                type: 'Heuristic Usage Detect'
                            };
                        impactedModules[filename].usages = [
                            ...new Set([...impactedModules[filename].usages, ...usages])
                        ];
                    }
                }
            }
            catch (e) { }
        }
    }
    if (Object.keys(impactedModules).length === 0) {
        return '> No significant downstream impact detected for the changed symbols.';
    }
    let mermaid = 'graph TD\n';
    mermaid += '  subgraph "Changed Files"\n';
    for (const mod of Object.keys(impactedModules)) {
        const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_');
        mermaid += `    ${safeMod}["${mod}"]\n`;
    }
    mermaid += '  end\n';
    mermaid += '  subgraph "Impacted Modules"\n';
    for (const [mod, data] of Object.entries(impactedModules)) {
        const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_');
        const uniqueUsages = [...new Set(data.usages)];
        uniqueUsages.slice(0, 5).forEach(u => {
            const safeU = u.replace(/[^a-zA-Z0-9]/g, '_');
            mermaid += `    ${safeU}["${u}"]\n`;
            mermaid += `    ${safeMod} -- "${data.type}" --> ${safeU}\n`;
            // Architectural Guard: Detect potential violations
            if (mod.toLowerCase().includes('controller') &&
                (u.toLowerCase().includes('db') ||
                    u.toLowerCase().includes('repository'))) {
                mermaid += `    ${safeU} -- "❌ VIOLATION: Controller to DB" --> ${safeMod}\n`;
            }
        });
        if (uniqueUsages.length > 5) {
            const moreId = `more_${safeMod}`;
            mermaid += `    ${moreId}["... and ${uniqueUsages.length - 5} more"]\n`;
            mermaid += `    ${safeMod} -.-> ${moreId}\n`;
        }
    }
    mermaid += '  end\n';
    return `\n<details>\n<summary>Visual Impact Graph (Mermaid)</summary>\n\n\`\`\`mermaid\n${mermaid}\`\`\`\n\n</details>\n`;
};
const findExports = (filename, content, project) => {
    if (filename.endsWith('.py')) {
        // Python symbols (functions, classes)
        const pyRegex = /^\s*(?:def|class)\s+([a-zA-Z0-9_$]+)/gm;
        const exports = [];
        let match;
        while ((match = pyRegex.exec(content)) !== null) {
            exports.push(match[1]);
        }
        return exports;
    }
    if (filename.endsWith('.go')) {
        // Go symbols (exported functions, types, vars - starting with uppercase)
        const goRegex = /^\s*(?:func|type|const|var)\s+([A-Z][a-zA-Z0-9_$]*)/gm;
        const exports = [];
        let match;
        while ((match = goRegex.exec(content)) !== null) {
            exports.push(match[1]);
        }
        return exports;
    }
    if (!filename.endsWith('.ts') &&
        !filename.endsWith('.tsx') &&
        !filename.endsWith('.js') &&
        !filename.endsWith('.jsx')) {
        // Fallback to generic regex for other files
        const exportRegex = /export\s+(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+([a-zA-Z0-9_$]+)/g;
        const exports = [];
        let match;
        while ((match = exportRegex.exec(content)) !== null) {
            exports.push(match[1]);
        }
        return exports;
    }
    try {
        const sourceFile = project.createSourceFile(filename, content, {
            overwrite: true
        });
        const exports = [];
        sourceFile.getExportedDeclarations().forEach((declarations, name) => {
            exports.push(name);
        });
        return exports;
    }
    catch (e) {
        info(`ts-morph failed for ${filename}: ${e}`);
        return [];
    }
};
const findUsages = async (filename, content, project) => {
    const exports = findExports(filename, content, project);
    let usagesSummary = '';
    for (const exp of exports) {
        try {
            // B2 Fix: escape special regex/shell chars in export name
            const safeExp = escapeRegex(exp);
            const grepResult = (0, utils_1.prixExec)(`git grep -nE "import.*${safeExp}|require.*${safeExp}|${safeExp}\\." -- . ${(0, utils_1.quote)(`:(exclude)${filename}`)}`, { encoding: 'utf8' });
            const lines = grepResult.split('\n').filter(l => l.trim() !== '');
            if (lines.length > 0) {
                usagesSummary += `\nUsages of ${exp} in codebase (Potential breakages): \n`;
                lines.slice(0, 5).forEach(l => {
                    usagesSummary += `  - ${l}\n`;
                });
                if (lines.length > 5) {
                    usagesSummary += `  - ... and ${lines.length - 5} more potential usages.\n`;
                }
            }
        }
        catch (e) {
            info(`No usages found for ${exp} in codebase or error during grep.`);
        }
    }
    return usagesSummary.trim();
};
const checkIfDocumentationOnly = (diff) => {
    const lines = diff.split('\n');
    let hasLogicChange = false;
    for (const line of lines) {
        if (line.startsWith('+') || line.startsWith('-')) {
            const content = line.substring(1).trim();
            // Skip empty or purely comment/doc lines
            if (content === '')
                continue;
            if (content.startsWith('//') ||
                content.startsWith('/*') ||
                content.startsWith('*') ||
                content.startsWith('#') ||
                content.startsWith('"""') ||
                content.startsWith("'''")) {
                continue;
            }
            // If it's not a comment, it might be logic
            hasLogicChange = true;
            break;
        }
    }
    return !hasLogicChange;
};
/**
 * Safe validation - only AST analysis, NO code execution.
 * Replaces runCIFeedback which executed LLM-generated code (RCE risk).
 */
const runCIFeedback = async (filename, remedy, startLine, endLine, project, originalContent) => {
    // SECURITY FIX: Only perform AST validation, never execute LLM-generated code
    // Previously this function wrote remedy to disk and executed linters/compilers (RCE risk)
    if (remedy === '')
        return '';
    // Only validate TypeScript/JavaScript via AST
    if (!filename.endsWith('.ts') && !filename.endsWith('.js')) {
        return ''; // Skip non-TS/JS files - rely on AST validation in validateRemedyAST
    }
    try {
        const mergedContent = originalContent
            ? applyFixToFile(originalContent, remedy, startLine, endLine)
            : remedy;
        const tempFile = `__ci_check_${Date.now()}_${path.basename(filename)}`;
        let sourceFile = null;
        try {
            sourceFile = project.createSourceFile(tempFile, mergedContent, {
                overwrite: true
            });
            const diagnostics = sourceFile.getPreEmitDiagnostics();
            // Only report syntax errors - not type errors (might be missing context)
            const syntaxErrors = diagnostics.filter((d) => {
                const code = d.getCode();
                // Syntax-only error codes
                return [
                    1002, 1005, 1009, 1014, 1110, 1126, 1160, 1161, 1185, 1434, 1704, 1803
                ].includes(code);
            });
            if (syntaxErrors.length > 0) {
                const msgs = syntaxErrors
                    .slice(0, 2)
                    .map((d) => d.getMessageText());
                return `❌ Syntax error: ${msgs.join('; ')}`;
            }
            return '✅ AST validation passed';
        }
        finally {
            if (sourceFile) {
                try {
                    project.removeSourceFile(sourceFile);
                }
                catch (_) { }
            }
        }
    }
    catch (e) {
        return `❌ Validation error: ${e.message}`;
    }
};
/**
 * Find existing bot PR for the current PR
 */
const findExistingBotPR = async (octokit, repo, prNumber) => {
    try {
        const branchName = `prix/fix/pr-${prNumber}`;
        const { data: prs } = await octokit.pulls.list({
            owner: repo.owner,
            repo: repo.repo,
            state: 'open',
            head: `${repo.owner}:${branchName}`
        });
        return (prs.find((pr) => pr.title.includes('[PRIX AUTO-FIX]') ||
            pr.title.includes('[AI-REMEDY]') ||
            pr.user?.type === 'Bot') || null);
    }
    catch (e) {
        info(`Error checking for existing PR: ${e}`);
        return null;
    }
};
/**
 * Update existing PR with new changes
 */
const updateExistingPR = async (octokit, repo, existingPR, suggestions, prNumber) => {
    try {
        info(`Updating existing PR #${existingPR.number} with ${suggestions.length} new suggestions`);
        // Commit new changes to same branch
        (0, utils_1.prixExec)(`git add .`);
        (0, utils_1.prixExec)(`git commit -m ${(0, utils_1.quote)(`[PRIX AUTO-FIX] Updated fixes for PR #${prNumber}`)}`);
        // FIX: Fetch and rebase before push to avoid stale info errors
        info('🔄 Syncing with remote before push...');
        try {
            (0, utils_1.prixExec)(`git fetch origin prix/fix/pr-${prNumber}`);
            (0, utils_1.prixExec)(`git rebase origin/prix/fix/pr-${prNumber}`);
        }
        catch (syncErr) {
            info('⚠️ Could not rebase, continuing with force push...');
        }
        // Push with retry logic
        let pushAttempts = 0;
        const maxPushAttempts = 2;
        while (pushAttempts < maxPushAttempts) {
            pushAttempts++;
            try {
                (0, utils_1.prixExec)(`git push origin prix/fix/pr-${prNumber} --force-with-lease`);
                info(`✅ Branch pushed successfully (attempt ${pushAttempts})`);
                break;
            }
            catch (pushErr) {
                if (pushAttempts < maxPushAttempts &&
                    pushErr.message?.includes('stale info')) {
                    info(`❌ Push failed - branch out of sync. Retrying with latest changes...`);
                    try {
                        (0, utils_1.prixExec)(`git fetch origin prix/fix/pr-${prNumber}`);
                        (0, utils_1.prixExec)(`git rebase origin/prix/fix/pr-${prNumber}`);
                    }
                    catch {
                        // Ignore rebase errors, will retry push
                    }
                }
                else {
                    throw pushErr;
                }
            }
        }
        // Update PR body with new changes
        const updatedBody = `This PR contains autonomous fixes for PR #${prNumber} generated by PRIX AI.
        
### Latest Summary of Changes:
${suggestions
            .map(s => `- **${s.filename}**: lines ${s.startLine}-${s.endLine}`)
            .join('\n')}

**Updated:** ${new Date().toISOString()}

These suggestions have been validated via AST analysis. Please review carefully before merging.`;
        await octokit.pulls.update({
            owner: repo.owner,
            repo: repo.repo,
            pull_number: existingPR.number,
            body: updatedBody
        });
        info(`Successfully updated PR #${existingPR.number}: ${existingPR.html_url}`);
    }
    catch (e) {
        warning(`Failed to update PR: ${e.message}`);
    }
};
/**
 * Create new PR with fixes
 */
const createNewPR = async (octokit, repo, suggestions, prNumber) => {
    try {
        info(`Creating new PR with ${suggestions.length} suggestions`);
        // Create new branch and commit changes
        (0, utils_1.prixExec)(`git add .`);
        (0, utils_1.prixExec)(`git commit -m ${(0, utils_1.quote)(`[PRIX AUTO-FIX] Automated fixes for PR #${prNumber}`)}`);
        // Push with retry logic to handle race conditions
        let pushAttempts = 0;
        const maxPushAttempts = 2;
        while (pushAttempts < maxPushAttempts) {
            pushAttempts++;
            try {
                (0, utils_1.prixExec)(`git push origin prix/fix/pr-${prNumber}`);
                info(`✅ Branch pushed successfully (attempt ${pushAttempts})`);
                break;
            }
            catch (pushErr) {
                if (pushAttempts < maxPushAttempts) {
                    info(`⚠️ Push failed, retrying...`);
                    try {
                        (0, utils_1.prixExec)(`git fetch origin`);
                    }
                    catch {
                        // Ignore fetch errors
                    }
                }
                else {
                    throw pushErr;
                }
            }
        }
        // Create DRAFT PR
        const { data: newPR } = await octokit.pulls.create({
            owner: repo.owner,
            repo: repo.repo,
            title: `[PRIX AUTO-FIX] Verified Fixes for PR #${prNumber}`,
            head: `prix/fix/pr-${prNumber}`,
            base: exports.context.payload.pull_request.head.ref,
            draft: true, // SECURITY: Always create as draft
            body: `This PR contains autonomous fixes for PR #${prNumber} generated by PRIX AI.
        
### Summary of Changes:
${suggestions
                .map(s => `- **${s.filename}**: lines ${s.startLine}-${s.endLine}`)
                .join('\n')}

These suggestions have been validated via AST analysis. Please review carefully before merging.`
        });
        info(`Created new PR #${newPR.number}: ${newPR.html_url}`);
        (0, events_1.trackEvent)('AUTO_PR_SUCCESS', {
            newPrNumber: newPR.number,
            repo: `${repo.owner}/${repo.repo}`
        });
    }
    catch (e) {
        warning(`Failed to create PR: ${e.message}`);
        (0, events_1.trackError)(e, {
            flow: 'auto_pr_create_legacy',
            repo: `${repo.owner}/${repo.repo}`
        });
    }
};
// IDEMPOTENCY: Persistent storage for processed commits (repo-scoped)
const IDEMPOTENCY_FILE = './.prix_processed_commits.json';
const MAX_ENTRIES = 500;
const loadProcessedCommits = () => {
    try {
        if (fs.existsSync(IDEMPOTENCY_FILE)) {
            return JSON.parse(fs.readFileSync(IDEMPOTENCY_FILE, 'utf-8'));
        }
    }
    catch (e) {
        warning(`Could not load idempotency file: ${e}`);
    }
    return [];
};
const saveProcessedCommits = (data) => {
    try {
        // Keep last MAX_ENTRIES to prevent unbounded growth
        const trimmed = data.slice(-MAX_ENTRIES);
        fs.writeFileSync(IDEMPOTENCY_FILE, JSON.stringify(trimmed, null, 2));
    }
    catch (e) {
        warning(`Could not save idempotency data: ${e}`);
    }
};
const isAlreadyProcessed = (repo, sha) => {
    const data = loadProcessedCommits();
    return data.some(e => e.repo === repo && e.sha === sha);
};
const markProcessed = (repo, sha) => {
    const data = loadProcessedCommits();
    data.push({ repo, sha, timestamp: Date.now() });
    saveProcessedCommits(data);
};
/**
 * Validate that line numbers fall within actual patch hunks
 */
const validateLineRange = (startLine, endLine, patches) => {
    for (const [patchStart, patchEnd] of patches) {
        if (startLine >= patchStart && endLine <= patchEnd) {
            return true;
        }
    }
    return false;
};
/**
 * Find PR by branch name (checks both open and closed)
 */
const findPRByBranch = async (owner, repo, branchName) => {
    try {
        // Check open PRs first
        const { data: openPRs } = await octokit_1.octokit.pulls.list({
            owner,
            repo,
            head: `${owner}:${branchName}`,
            state: 'open'
        });
        if (openPRs.length > 0) {
            return {
                number: openPRs[0].number,
                html_url: openPRs[0].html_url,
                state: 'open'
            };
        }
        // Check closed PRs (for idempotency)
        const { data: closedPRs } = await octokit_1.octokit.pulls.list({
            owner,
            repo,
            head: `${owner}:${branchName}`,
            state: 'closed'
        });
        if (closedPRs.length > 0) {
            return {
                number: closedPRs[0].number,
                html_url: closedPRs[0].html_url,
                state: 'closed'
            };
        }
        return null;
    }
    catch (e) {
        info(`Could not search for PRs: ${e}`);
        return null;
    }
};
/**
 * Post feedback comment to GitHub PR
 */
const postAutoPRFeedback = async (owner, repo, prNumber, message) => {
    try {
        await octokit_1.octokit.issues.createComment({
            owner,
            repo,
            issue_number: prNumber,
            body: `## 🤖 PRIX Auto-PR Update\n\n${message}\n\n---\n*Auto-generated by PRIX AI*`
        });
    }
    catch (e) {
        warning(`Could not post feedback comment: ${e}`);
    }
};
const createRemedyPR = async ({ suggestions, options, forceDraft = false }) => {
    // REMOVED: ENABLE_AUTO_PR check - now command-triggered via !prix fix
<<<<<<< HEAD
    // CRITICAL: Filter out suggestions for generated files
    const nonGeneratedSuggestions = suggestions.filter(s => !(0, generated_filter_1.isGeneratedFile)(s.filename));
    // Log auto-fix safety
    if (suggestions.length !== nonGeneratedSuggestions.length) {
        const skippedCount = suggestions.length - nonGeneratedSuggestions.length;
        console.log(`AUTO_FIX_SAFETY: Skipped ${skippedCount} suggestions for generated files`);
        for (const suggestion of suggestions) {
            if ((0, generated_filter_1.isGeneratedFile)(suggestion.filename)) {
                (0, generated_filter_1.logIgnoredFile)(suggestion.filename, 0);
            }
        }
    }
    // If only generated files were changed, skip auto-fix entirely
    if (nonGeneratedSuggestions.length === 0) {
        warning('AUTO_FIX_SKIPPED: All suggestions target generated files');
        return;
    }
    // Use filtered suggestions for auto-fix
    const filteredSuggestions = nonGeneratedSuggestions;
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    // Git operations setup
    if (exports.context.payload.pull_request == null) {
        warning('No pull request found in context, cannot create remedy PR.');
        return;
    }
    const prNumber = getSafePRNumber(exports.context);
    if (prNumber === null) {
        warning('Cannot determine PR number for remedy PR creation');
        return;
    }
    const baseBranch = exports.context.payload.pull_request.base.ref;
    const commitSHA = exports.context.payload.pull_request?.head?.sha;
    // Get correct owner/repo from webhook payload
    const owner = exports.context.payload.repository.owner.login;
    const repoName = exports.context.payload.repository.name;
    const repoFullName = `${owner}/${repoName}`;
    // IDEMPOTENCY: Check if we've already processed this commit (persistent, repo-scoped)
    if (commitSHA && isAlreadyProcessed(repoFullName, commitSHA)) {
        info(`⏭️ Already processed commit ${commitSHA.substring(0, 7)} for ${repoFullName}, skipping duplicate work`);
        return;
    }
    // UNIQUE BRANCH: Add short SHA to prevent collisions
    const shortSHA = commitSHA
        ? commitSHA.substring(0, 7)
        : Date.now().toString(36);
    const branchName = `prix/fix/pr-${prNumber}-${shortSHA}`;
    info(`🔧 PR Setup: owner=${owner}, repo=${repoName}, branch=${branchName}, base=${baseBranch}`);
    // B4 Fix: removed inline require — using top-level imports
    const store = context_1.als.getStore();
    const workingDir = store?.workingDir || process.cwd();
    // Filter suggestions by AST validation confidence
<<<<<<< HEAD
    const validSuggestions = filteredSuggestions.filter(s => {
=======
    const validSuggestions = suggestions.filter(s => {
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        // Skip only if explicitly failed
        if (s.astValid === false && s.validationConfidence === 'failed') {
            info(`⏭️ Skipping failed fix for ${s.filename}:${s.startLine}`);
            return false;
        }
        // Accept partial confidence but mark for review
        if (s.validationConfidence === 'partial') {
            info(`⚠️ Partial validation for ${s.filename}:${s.startLine} - will include with review note`);
        }
        return true;
    });
    // Separate fully verified vs partial
    const strongFixes = validSuggestions.filter(s => s.validationConfidence === 'strong');
    const partialFixes = validSuggestions.filter(s => s.validationConfidence === 'partial');
    // Determine if we should create a draft PR
    // Draft if: forced, has partial fixes, or has validation failures
    const hasValidationIssues = partialFixes.length > 0 || strongFixes.length === 0;
    const createDraft = forceDraft || hasValidationIssues;
    if (validSuggestions.length === 0) {
        info('⚠️ No valid fixes to create PR (all failed validation)');
        await postAutoPRFeedback(owner, repoName, prNumber, '⚠️ **No valid fixes available**\n\nAll suggested fixes failed AST validation. Please review the comments for manual fix suggestions.');
        return;
    }
    info(`✅ Processing ${validSuggestions.length} fix(es) (${strongFixes.length} fully verified, ${partialFixes.length} partial)`);
    try {
        // Check if we are in a git repo
        (0, utils_1.prixExec)('git rev-parse --is-inside-work-tree');
        // ============================================================
        // STEP 1: SAFE GIT STATE - Check for uncommitted changes
        // ============================================================
        const hasLocalChanges = (0, utils_1.prixExec)('git status --porcelain').toString().trim().length > 0;
        if (hasLocalChanges) {
            info('🔒 Stashing uncommitted changes before branch switch...');
            try {
                (0, utils_1.prixExec)('git stash push --include-untracked -m "prix-auto-stash"');
                info('✅ Local changes stashed');
            }
            catch (stashErr) {
                warning(`⚠️ Could not stash changes: ${stashErr}`);
            }
        }
        // ============================================================
        // STEP 2: Fetch and reset branch BEFORE applying fixes
        // ============================================================
        info(`🔄 Fetching remote origin...`);
        (0, utils_1.prixExec)('git fetch origin');
        info(`🔀 Setting up branch: ${branchName}`);
        try {
            (0, utils_1.prixExec)(`git checkout ${(0, utils_1.quote)(branchName)}`);
            info(`✅ Using existing branch: ${branchName}`);
            // Reset to remote to avoid stale info errors
            info(`🔄 Resetting branch to origin/${branchName}...`);
            (0, utils_1.prixExec)(`git reset --hard origin/${branchName}`);
        }
        catch {
            // Branch doesn't exist, create from base
            try {
                (0, utils_1.prixExec)(`git checkout ${(0, utils_1.quote)(baseBranch)}`);
            }
            catch {
                (0, utils_1.prixExec)(`git fetch origin ${(0, utils_1.quote)(baseBranch)}`);
                (0, utils_1.prixExec)(`git checkout -b ${(0, utils_1.quote)(baseBranch)} origin/${(0, utils_1.quote)(baseBranch)}`);
            }
            (0, utils_1.prixExec)(`git checkout -b ${(0, utils_1.quote)(branchName)}`);
            info(`✅ Created new branch: ${branchName} from ${baseBranch}`);
        }
        // DO NOT restore stash - we want clean remote state before applying fixes
        // Configure git user
        (0, utils_1.prixExec)(`git config user.name "github-actions[bot]"`);
        (0, utils_1.prixExec)(`git config user.email "github-actions[bot]@users.noreply.github.com"`);
        // ============================================================
        // STEP 3: Apply fixes AFTER branch switch
        // ============================================================
        info('📝 Applying fixes to files...');
        // Group suggestions by file
        const suggestionsByFile = {};
        for (const s of validSuggestions) {
            if (!suggestionsByFile[s.filename]) {
                suggestionsByFile[s.filename] = [];
            }
            suggestionsByFile[s.filename].push(s);
        }
        const modifiedFiles = [];
        // Apply suggestions from bottom to top for each file
        for (const filename of Object.keys(suggestionsByFile)) {
            const absFilename = path.resolve(workingDir, filename);
            if (!fs.existsSync(absFilename)) {
                warning(`⚠️ File ${filename} not found, skipping.`);
                continue;
            }
            const content = fs.readFileSync(absFilename, 'utf8');
            const lines = content.split('\n');
            // Sort by startLine descending to avoid line number shifts
            const fileSuggestions = suggestionsByFile[filename].sort((a, b) => b.startLine - a.startLine);
            for (const s of fileSuggestions) {
                const startIndex = s.startLine - 1;
                const numLinesToRemove = s.endLine - s.startLine + 1;
                lines.splice(startIndex, numLinesToRemove, s.suggestion);
            }
            fs.writeFileSync(absFilename, lines.join('\n'));
            modifiedFiles.push(filename);
            info(`✅ Applied ${fileSuggestions.length} fix(es) to ${filename}`);
        }
        if (modifiedFiles.length === 0) {
            info('⚠️ No files were modified, skipping PR creation.');
            await postAutoPRFeedback(owner, repoName, prNumber, '⚠️ **No changes applied**\n\nCould not apply any fixes. Files may not exist or changes already present.');
            return;
        }
        // ============================================================
        // STEP 4: Stage, commit (NO-OP GUARD), and push
        // ============================================================
        info('📦 Staging changes...');
        (0, utils_1.prixExec)(`git add ${modifiedFiles.map(utils_1.quote).join(' ')}`);
        // NO-OP GUARD: Check for actual changes before commit
        const statusOutput = (0, utils_1.prixExec)('git status --porcelain').toString().trim();
        if (statusOutput.length === 0) {
            info('ℹ️ No changes to commit (files already in desired state). Skipping.');
            await postAutoPRFeedback(owner, repoName, prNumber, 'ℹ️ **No changes needed**\n\nThe files are already in the desired state. No PR created.');
            return;
        }
        // Commit changes
        info('💾 Committing changes...');
        (0, utils_1.prixExec)(`git commit -m ${(0, utils_1.quote)(`[PRIX AUTO-FIX] Automated fixes for PR #${prNumber}`)}`);
        info(`✅ Committed fixes for ${modifiedFiles.length} file(s)`);
        // Push with smart strategy: detect if remote branch exists
        info(`🚀 Pushing to origin/${branchName}...`);
        try {
            // Check if remote branch exists
            let remoteExists = false;
            try {
                const lsRemote = (0, utils_1.prixExec)(`git ls-remote origin ${(0, utils_1.quote)(branchName)}`);
                remoteExists = lsRemote.trim().length > 0;
                info(`🔍 Remote branch check: ${remoteExists ? 'exists' : 'new branch'}`);
            }
            catch {
                // If ls-remote fails, assume branch doesn't exist
                info('⚠️ Could not check remote branch status, assuming new branch');
            }
            if (!remoteExists) {
                // New branch: simple push (no force needed)
                (0, utils_1.prixExec)(`git push origin ${(0, utils_1.quote)(branchName)}`);
                info('✅ New branch pushed successfully');
            }
            else {
                // Existing branch: fetch first to update lease, then force-with-lease
                info('🔄 Fetching remote branch before force push...');
                try {
                    (0, utils_1.prixExec)(`git fetch origin ${(0, utils_1.quote)(branchName)}`);
                    info('✅ Remote branch fetched');
                }
                catch (fetchErr) {
                    warning(`⚠️ Could not fetch remote branch: ${fetchErr}`);
                }
                (0, utils_1.prixExec)(`git push origin ${(0, utils_1.quote)(branchName)} --force-with-lease`);
                info('✅ Branch force-pushed with lease check');
            }
        }
        catch (pushErr) {
            // Last resort: try regular force push
            warning(`⚠️ Push failed: ${pushErr.message}. Trying force push...`);
            (0, utils_1.prixExec)(`git push origin ${(0, utils_1.quote)(branchName)} --force`);
            info('✅ Branch force-pushed (last resort)');
        }
        // ============================================================
        // STEP 5: Find existing PR (open or closed) or create new one
        // ============================================================
        info('🔍 Checking for existing PR...');
        const existingPR = await findPRByBranch(owner, repoName, branchName);
        // Build PR description
        const buildFixPreview = (fixes) => fixes
            .map(s => {
            const preview = s.suggestion.split('\n')[0].substring(0, 50);
            return `- **${s.filename}:${s.startLine}** - ${preview}${preview.length >= 50 ? '...' : ''}`;
        })
            .join('\n');
        // Build validation issues section
        const validationIssues = [];
        if (partialFixes.length > 0) {
            validationIssues.push(`- Partial validation for ${partialFixes.length} fix(es)`);
        }
        if (strongFixes.length === 0) {
            validationIssues.push('- No fully verified fixes available');
        }
        const prTitle = createDraft
            ? `[Draft] AI-generated fixes for PR #${prNumber}`
            : `AI-generated fixes for PR #${prNumber}`;
        const prBody = `## 🤖 PRIX Auto-Fix for PR #${prNumber}

This${createDraft ? ' draft' : ''} PR contains automated fixes generated by PRIX AI.
${createDraft ? '\n⚠️ This PR was generated automatically but some validations failed.\nPlease review changes carefully before merging.' : ''}

### 🔍 Fix Preview:
${strongFixes.length > 0
            ? `**✅ Fully Verified (${strongFixes.length}):**\n${buildFixPreview(strongFixes)}`
            : ''}
${partialFixes.length > 0
            ? `\n**⚠️ Review Suggested (${partialFixes.length}):**\n${buildFixPreview(partialFixes)}`
            : ''}

${validationIssues.length > 0 ? `### Validation Issues\n${validationIssues.join('\n')}\n` : ''}

### ✅ Validation Status:
- Fully Verified: ${strongFixes.length} fix(es)
- Review Suggested: ${partialFixes.length} fix(es)
${createDraft ? '- Draft Mode: Protected for manual review' : '- Ready for review'}

### 📝 Next Steps:
1. Review each fix carefully
2. Run tests to verify behavior
3. Merge when confident

---
*Generated by PRIX AI - Autonomous Code Review*`;
        if (existingPR) {
            if (existingPR.state === 'open') {
                info(`✅ Existing open PR found: #${existingPR.number}`);
                // Update PR description with latest changes
                try {
                    await octokit_1.octokit.pulls.update({
                        owner,
                        repo: repoName,
                        pull_number: existingPR.number,
                        body: prBody
                    });
                    info('📝 Updated PR description with latest changes');
                }
                catch (updateErr) {
                    warning(`Could not update PR description: ${updateErr}`);
                }
                await postAutoPRFeedback(owner, repoName, prNumber, `✅ **Existing PR updated**\n\nPR #${existingPR.number} has been updated with the latest fixes: ${existingPR.html_url}`);
            }
            else {
                info(`ℹ️ Found closed PR #${existingPR.number}, creating new PR`);
                // Fall through to create new PR
                existingPR.state = 'closed';
            }
        }
        if (!existingPR || existingPR.state === 'closed') {
            info('🆕 Creating new pull request...');
            try {
                const { data: newPR } = await octokit_1.octokit.pulls.create({
                    owner,
                    repo: repoName,
                    title: prTitle,
                    head: branchName,
                    base: baseBranch,
                    draft: createDraft,
                    body: prBody
                });
                info(`🚀 New PR created: #${newPR.number} - ${newPR.html_url}`);
                (0, events_1.trackEvent)('AUTO_PR_SUCCESS', {
                    newPrNumber: newPR.number,
                    originalPrNumber: prNumber,
                    repo: `${owner}/${repoName}`
                });
                await postAutoPRFeedback(owner, repoName, prNumber, `🚀 **New PR created**\n\nPR #${newPR.number} with automated fixes: ${newPR.html_url}`);
            }
            catch (err) {
                // Handle race condition: PR created between check and create
                if (err.message?.includes('already exist') || err.status === 422) {
                    info('ℹ️ PR already exists (race condition), fetching...');
                    const racePR = await findPRByBranch(owner, repoName, branchName);
                    if (racePR && racePR.state === 'open') {
                        info(`✅ Using existing PR: #${racePR.number}`);
                        await postAutoPRFeedback(owner, repoName, prNumber, `✅ **Using existing PR**\n\nPR #${racePR.number}: ${racePR.html_url}`);
                    }
                    else {
                        warning('⚠️ Could not find existing PR after race condition');
                        await postAutoPRFeedback(owner, repoName, prNumber, '⚠️ **PR creation issue**\n\nA PR may already exist but could not be located. Please check manually.');
                    }
                }
                else {
                    error(`❌ PR creation failed: ${err.message}`);
                    (0, events_1.trackError)(err, {
                        flow: 'auto_pr_create',
                        prNumber,
                        repo: `${owner}/${repoName}`
                    });
                    await postAutoPRFeedback(owner, repoName, prNumber, `❌ **PR creation failed** — ${err.message}\n\nRetrying with latest changes or check branch permissions...`);
                    throw err;
                }
            }
        }
        // IDEMPOTENCY: Persist commit SHA after successful completion (repo-scoped)
        if (commitSHA) {
            markProcessed(repoFullName, commitSHA);
        }
        info('✅ Auto-PR pipeline completed successfully');
    }
    catch (e) {
        warning(`❌ Auto-PR failed: ${e.message}`);
        await postAutoPRFeedback(owner, repoName, prNumber, `❌ **Auto-PR failed**\n\nError: ${e.message}\n\nPlease check the logs for details.`);
        throw e;
    }
};
exports.createRemedyPR = createRemedyPR;
const run = async (probotContext, options, prompts) => {
    // Setup logger shim using context.log
    info = (msg) => probotContext.log.info(msg);
    warning = (msg) => probotContext.log.warn(msg);
    error = (msg) => probotContext.log.error(msg);
    // ELITE: Start review timing
    (0, commenter_1.startReviewTimer)();
    // global 'context' and 'repo' are now Proxy objects linked to ALS
    (0, commenter_1.setCommenterContext)(probotContext);
    // Legacy shim
    (0, octokit_1.setOctokit)(probotContext.octokit);
    // Initialize bots
    const lightAIOptions = new options_1.AIOptions(options.lightModel, options.lightTokenLimits);
    const heavyAIOptions = new options_1.AIOptions(options.heavyModel, options.heavyTokenLimits);
    const lightBot = new bot_1.Bot(options, lightAIOptions);
    const heavyBot = new bot_1.Bot(options, heavyAIOptions);
    const prNumber = getSafePRNumber(probotContext);
    if (prNumber === null) {
        probotContext.log.error('Cannot determine PR number for audit');
        return;
    }
    probotContext.log.info(`PRIX Audit starting for PR #${prNumber}`);
    try {
        await (0, exports.codeReview)(lightBot, heavyBot, options, prompts);
        probotContext.log.info(`PRIX Audit completed for PR #${prNumber}`);
    }
    catch (err) {
        probotContext.log.error(`PRIX Audit failed: ${err.message}`);
        throw err;
    }
};
exports.run = run;
/**
 * Smart Context Extraction: Extracts only the relevant parts of a large file.
 * Includes imports, hunk windows, and parent scope headers.
 */
const getFileContext = (filename, fileContent, patches, project, maxContextTokens = 4000) => {
    if (!fileContent)
        return '';
    const lines = fileContent.split('\n');
    const contextLines = new Set();
    // 1. Keep imports and global declarations (top of file)
    for (let i = 0; i < Math.min(lines.length, 100); i++) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith('import') ||
            trimmed.startsWith('const') ||
            trimmed.startsWith('let') ||
            trimmed.startsWith('var') ||
            trimmed.startsWith('require')) {
            contextLines.add(i);
        }
    }
    // 2. Keep lines around hunks and parent scope
    for (const [start, end] of patches) {
        // Window around hunk
        for (let i = Math.max(0, start - 21); i < Math.min(lines.length, end + 20); i++) {
            contextLines.add(i);
        }
    }
    // 3. Parent Scope Detection (TS/JS specific)
    try {
        const ext = filename.split('.').pop();
        if (ext === 'ts' || ext === 'js' || ext === 'tsx' || ext === 'jsx') {
            const sourceFile = project.getSourceFile(filename) ||
                project.createSourceFile(filename, fileContent, { overwrite: true });
            for (const [start, end] of patches) {
                const node = sourceFile.getDescendantAtPos(sourceFile.compilerNode.getPositionOfLineAndCharacter(start - 1, 0));
                if (node) {
                    const parent = node.getFirstAncestor(a => a.getKind() === ts_morph_1.SyntaxKind.FunctionDeclaration ||
                        a.getKind() === ts_morph_1.SyntaxKind.MethodDeclaration ||
                        a.getKind() === ts_morph_1.SyntaxKind.ClassDeclaration ||
                        a.getKind() === ts_morph_1.SyntaxKind.InterfaceDeclaration);
                    if (parent) {
                        const pStart = parent.getStartLineNumber() - 1;
                        for (let i = pStart; i < Math.min(pStart + 5, lines.length); i++) {
                            contextLines.add(i);
                        }
                    }
                }
            }
        }
    }
    catch (e) {
        info(`Parent scope detection failed for ${filename}: ${e}`);
    }
    // 4. Assemble condensed file with token budget cap (B6 Fix)
    let condensed = '';
    let lastLine = -1;
    let tokenCount = 0;
    const sortedLines = Array.from(contextLines).sort((a, b) => a - b);
    for (const lineIndex of sortedLines) {
        const lineText = `${lineIndex + 1}: ${lines[lineIndex]}\n`;
        const lineTokens = (0, tokenizer_1.getTokenCount)(lineText);
        if (tokenCount + lineTokens > maxContextTokens) {
            condensed += `\n... [context truncated at ${maxContextTokens} token budget] ...\n`;
            break;
        }
        if (lastLine !== -1 && lineIndex > lastLine + 1) {
            condensed += `\n... [lines ${lastLine + 2} to ${lineIndex} hidden] ...\n`;
        }
        condensed += lineText;
        tokenCount += lineTokens;
        lastLine = lineIndex;
    }
    if (lastLine < lines.length - 1 && tokenCount <= maxContextTokens) {
        condensed += `\n... [lines ${lastLine + 2} to ${lines.length} hidden] ...\n`;
    }
    return condensed;
};
//# sourceMappingURL=review.js.map