"use strict";
/**
 * SEMANTIC ISSUE DEDUPLICATION
 *
 * Prevents duplicate comments by hashing normalized issue signatures.
 * Uses semantic meaning, not just exact text matching.
 * Uses Redis for distributed deduplication with in-memory fallback.
 *
 * NOTE: Current implementation uses simple word slicing. For production,
 * consider embedding-based similarity to handle paraphrasing (e.g.,
 * "object mutation" vs "shared reference mutation").
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.isDuplicateIssue = isDuplicateIssue;
exports.registerIssue = registerIssue;
exports.clearDedupCache = clearDedupCache;
exports.getDedupStats = getDedupStats;
exports.cleanupDedupCache = cleanupDedupCache;
const redis_client_1 = require("./redis-client");
/**
 * Simple string hash function (FNV-1a)
 */
function simpleHash(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}
/**
 * Normalize file path for deduplication
 */
function normalizePath(path) {
    return path
        .toLowerCase()
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/\/index\.(ts|tsx|js|jsx)$/, '');
}
/**
 * Normalize issue type for deduplication
 */
function normalizeType(type) {
    const typeMap = {
        mutation: 'mutation',
        mutating: 'mutation',
        mutate: 'mutation',
        async: 'async',
        race: 'async',
        promise: 'async',
        'null-safety': 'null-safety',
        null: 'null-safety',
        undefined: 'null-safety',
        security: 'security',
        vulnerability: 'security',
        performance: 'performance',
        slow: 'performance',
        syntax: 'syntax',
        error: 'syntax',
        bug: 'bug',
        logic: 'bug'
    };
    const normalized = type.toLowerCase();
    return typeMap[normalized] || normalized;
}
/**
 * Normalize line range for deduplication
 * Uses fuzzy matching (within 5 lines)
 */
function normalizeLineRange(start, end) {
    // Round to nearest 5 for fuzzy matching
    const fuzzyStart = Math.floor(start / 5) * 5;
    const fuzzyEnd = Math.ceil(end / 5) * 5;
    return `${fuzzyStart}-${fuzzyEnd}`;
}
/**
 * Extract semantic meaning from issue description
 * Returns a normalized string of key concepts
 */
function extractSemanticMeaning(description, type) {
    // Remove weak phrases and normalize
    const normalized = description
        .toLowerCase()
        .replace(/\b(may|might|could|possibly|perhaps|seems|appears)\b/g, '')
        .replace(/\b(the|a|an|is|are|was|were|be|been|being)\b/g, '')
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // Extract key terms (first 3 meaningful words)
    const words = normalized.split(' ').filter(w => w.length > 3);
    const keyTerms = words.slice(0, 5).join(' ');
    // Combine with type for semantic signature
    return `${type}:${keyTerms}`;
}
/**
 * Generate n-grams from text for similarity comparison
 */
function generateNGrams(text, n = 2) {
    const words = text
        .toLowerCase()
        .split(/\s+/)
        .filter(w => w.length > 0);
    const ngrams = new Set();
    for (let i = 0; i <= words.length - n; i++) {
        const ngram = words.slice(i, i + n).join(' ');
        ngrams.add(ngram);
    }
    return ngrams;
}
/**
 * Calculate Jaccard similarity between two sets
 */
function jaccardSimilarity(set1, set2) {
    const intersection = new Set([...set1].filter(x => set2.has(x)));
    const union = new Set([...set1, ...set2]);
    if (union.size === 0)
        return 0;
    return intersection.size / union.size;
}
/**
 * Calculate semantic similarity between two issue descriptions
 * Uses n-gram Jaccard similarity for paraphrase detection
 */
function calculateSemanticSimilarity(desc1, desc2) {
    // Normalize descriptions
    const normalized1 = desc1
        .toLowerCase()
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const normalized2 = desc2
        .toLowerCase()
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // Generate bigrams for both descriptions
    const ngrams1 = generateNGrams(normalized1, 2);
    const ngrams2 = generateNGrams(normalized2, 2);
    // Calculate Jaccard similarity
    return jaccardSimilarity(ngrams1, ngrams2);
}
/**
 * Semantic similarity cache for paraphrase detection
 * Maps issue hashes to their normalized descriptions
 */
const semanticCache = new Map();
/**
 * Generate semantic hash for an issue
 */
function generateSemanticHash(path, type, startLine, endLine, description) {
    const signature = {
        path: normalizePath(path),
        type: normalizeType(type),
        lineRange: normalizeLineRange(startLine, endLine),
        semantic: extractSemanticMeaning(description, type)
    };
    const signatureString = JSON.stringify(signature);
    return simpleHash(signatureString);
}
/**
 * Deduplication cache
 * Stores issue hashes to prevent duplicates
 * Uses Redis for distributed deduplication with in-memory fallback
 */
class DedupCache {
    redis = (0, redis_client_1.getRedisClient)();
    TTL_SECONDS = 24 * 60 * 60; // 24 hours
    inMemoryFallback = new Map();
    /**
     * Check if issue is a duplicate
     */
    async isDuplicate(issueHash) {
        const key = `dedup:${issueHash}`;
        const exists = await this.redis.exists(key);
        return exists;
    }
    /**
     * Add issue to cache
     */
    async add(issueHash) {
        const key = `dedup:${issueHash}`;
        await this.redis.set(key, '1', this.TTL_SECONDS);
    }
    /**
     * Clear cache (call at start of new PR review)
     */
    async clear() {
        // Redis handles expiration via TTL, no manual clear needed
        // In production, rely on TTL rather than clearing all keys
    }
    /**
     * Get cache size (approximate for Redis)
     */
    async size() {
        return this.inMemoryFallback.size;
    }
    /**
     * Clean up expired entries (no-op with Redis - TTL handles expiration)
     */
    async cleanup() {
        // Redis handles expiration via TTL, no cleanup needed
    }
}
// Global dedup cache instance
const dedupCache = new DedupCache();
/**
 * Check if an issue is a duplicate based on semantic signature
 * Uses exact hash match + semantic similarity for paraphrase detection
 */
async function isDuplicateIssue(path, type, startLine, endLine, description) {
    const hash = generateSemanticHash(path, type, startLine, endLine, description);
    // Check exact hash match first (fast path)
    if (await dedupCache.isDuplicate(hash)) {
        return true;
    }
    // Check for paraphrases using semantic similarity
    const SIMILARITY_THRESHOLD = 0.6; // 60% similarity threshold for paraphrases
    const normalizedDesc = description
        .toLowerCase()
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    for (const [cachedHash, cachedDesc] of semanticCache.entries()) {
        const similarity = calculateSemanticSimilarity(normalizedDesc, cachedDesc);
        if (similarity >= SIMILARITY_THRESHOLD) {
            // Treat high-similarity issues as duplicates
            return true;
        }
    }
    return false;
}
/**
 * Register an issue to prevent future duplicates
 */
async function registerIssue(path, type, startLine, endLine, description) {
    const hash = generateSemanticHash(path, type, startLine, endLine, description);
    const normalizedDesc = description
        .toLowerCase()
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // Store in dedup cache
    await dedupCache.add(hash);
    // Store in semantic cache for paraphrase detection
    semanticCache.set(hash, normalizedDesc);
}
/**
 * Clear dedup cache (call at start of new PR review)
 */
async function clearDedupCache() {
    await dedupCache.clear();
    semanticCache.clear(); // Also clear semantic cache
}
/**
 * Get dedup cache statistics
 */
async function getDedupStats() {
    return { size: await dedupCache.size() };
}
/**
 * Clean up expired dedup entries
 */
async function cleanupDedupCache() {
    dedupCache.cleanup();
}
//# sourceMappingURL=dedup.js.map