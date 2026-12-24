"use strict";
/**
 * PRIX Review Cache & Diff-Skip Utilities
 *
 * Pure, bounded TTL caches and fast comment/whitespace diff skipping extracted
 * from the review monolith for clarity and unit testing.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.hashString = hashString;
exports.getFixCacheKey = getFixCacheKey;
exports.shouldSkipDiff = shouldSkipDiff;
exports.getCachedResponse = getCachedResponse;
exports.setCachedResponse = setCachedResponse;
exports.getCachedValidation = getCachedValidation;
exports.setCachedValidation = setCachedValidation;
exports.evictExpiredCache = evictExpiredCache;
exports.clearFailedFixCache = clearFailedFixCache;
exports.markFailedFix = markFailedFix;
exports.hasFailedFix = hasFailedFix;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;
const failedFixCache = new Map();
const responseCache = new Map();
const validationCache = new Map();
function hashString(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = (hash << 5) - hash + char;
        hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
}
function getFixCacheKey(filename, startLine, endLine, remedy) {
    return `${filename}:${startLine}-${endLine}:${hashString(remedy)}`;
}
/**
 * Returns true if a unified diff touches ONLY comments and/or whitespace.
 */
function shouldSkipDiff(diff) {
    const lines = diff.split('\n');
    for (const line of lines) {
        if (!line.startsWith('+') && !line.startsWith('-'))
            continue;
        if (line.startsWith('+++') || line.startsWith('---'))
            continue;
        const content = line.slice(1).trim();
        if (content === '')
            continue;
        const isJustComment = /^\/\/.*/.test(content) ||
            /^\/\*.*/.test(content) ||
            /^\*.*/.test(content);
        if (!isJustComment) {
            return false;
        }
    }
    return true;
}
function getCachedResponse(cacheKey) {
    const cached = responseCache.get(cacheKey);
    if (!cached)
        return null;
    if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
        responseCache.delete(cacheKey);
        return null;
    }
    return cached.response;
}
function setCachedResponse(cacheKey, response) {
    responseCache.set(cacheKey, { response, timestamp: Date.now() });
    if (responseCache.size > MAX_CACHE_ENTRIES) {
        const now = Date.now();
        for (const [key, entry] of responseCache.entries()) {
            if (now - entry.timestamp > CACHE_TTL_MS / 2) {
                responseCache.delete(key);
            }
        }
    }
}
function getCachedValidation(cacheKey) {
    const cached = validationCache.get(cacheKey);
    if (!cached)
        return null;
    if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
        validationCache.delete(cacheKey);
        return null;
    }
    return { valid: cached.valid, error: cached.error };
}
function setCachedValidation(cacheKey, valid, error) {
    validationCache.set(cacheKey, { valid, error, timestamp: Date.now() });
}
function evictExpiredCache() {
    const now = Date.now();
    for (const [key, timestamp] of failedFixCache.entries()) {
        if (now - timestamp > CACHE_TTL_MS) {
            failedFixCache.delete(key);
        }
    }
}
function clearFailedFixCache() {
    failedFixCache.clear();
}
function markFailedFix(cacheKey) {
    failedFixCache.set(cacheKey, Date.now());
}
function hasFailedFix(cacheKey) {
    const ts = failedFixCache.get(cacheKey);
    if (ts === undefined)
        return false;
    if (Date.now() - ts > CACHE_TTL_MS) {
        failedFixCache.delete(cacheKey);
        return false;
    }
    return true;
}
//# sourceMappingURL=cache.js.map