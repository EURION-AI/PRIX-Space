"use strict";
/**
 * TEXT NORMALIZATION UTILITIES
 *
 * Consolidates string cleanup operations into a single, maintainable module.
 * Replaces fragile .replace().replace().replace() chains throughout the codebase.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeReviewLanguage = normalizeReviewLanguage;
exports.stripMarkdown = stripMarkdown;
exports.extractKeyTerms = extractKeyTerms;
exports.cleanDescription = cleanDescription;
exports.generateMinimalDescription = generateMinimalDescription;
/**
 * Normalize review language by removing weak phrases and standardizing terminology
 */
function normalizeReviewLanguage(text) {
    if (!text)
        return '';
    let normalized = text;
    // Remove weak/hedging phrases
    const weakPhrases = [
        /\bmay cause (?:unexpected )?(?:issues?|problems?|behavior)\b/gi,
        /\bcould lead to\b/gi,
        /\bmight lead to\b/gi,
        /\bhowever,?\s*/gi,
        /\bin this specific case,?\s*/gi,
        /\bplease note,?\s*/gi,
        /\bit's recommended that\s*/gi,
        /\bit is recommended that\s*/gi,
        /\bconsider\s+/gi,
        /\bsuggested to\s+/gi,
        /\bappears to be\b/gi,
        /\bseems to be\b/gi,
        /\bmight be\b/gi,
        /\bcould be\b/gi,
        /\bpossibly\b/gi,
        /\bperhaps\b/gi
    ];
    for (const phrase of weakPhrases) {
        normalized = normalized.replace(phrase, '');
    }
    // Standardize terminology
    normalized = normalized.replace(/\binconsistent indentation\b/gi, 'incorrect indentation');
    normalized = normalized.replace(/\bthis code\b/gi, 'code');
    // Remove excessive whitespace
    normalized = normalized.replace(/\s+/g, ' ').trim();
    return normalized;
}
/**
 * Remove markdown formatting for plain text comparison
 */
function stripMarkdown(text) {
    if (!text)
        return '';
    return text
        .replace(/```[\s\S]*?```/g, '') // Remove code blocks
        .replace(/\*\*/g, '') // Remove bold
        .replace(/\*/g, '') // Remove italic
        .replace(/`/g, '') // Remove inline code
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // Remove links
        .trim();
}
/**
 * Extract key terms from text (first 5 meaningful words)
 */
function extractKeyTerms(text, limit = 5) {
    if (!text)
        return '';
    const normalized = normalizeReviewLanguage(text);
    const words = normalized.split(' ').filter(w => w.length > 3);
    return words.slice(0, limit).join(' ');
}
/**
 * Clean description for display (removes code blocks, weak phrases)
 */
function cleanDescription(text) {
    if (!text)
        return '';
    let cleaned = stripMarkdown(text);
    cleaned = normalizeReviewLanguage(cleaned);
    // Remove confidence statements (handled separately)
    cleaned = cleaned.replace(/confidence\s*:\s*(high|medium|low)/gi, '');
    return cleaned.trim();
}
/**
 * Generate minimal, actionable description
 */
function generateMinimalDescription(description, type, context) {
    let minimal = cleanDescription(description);
    // Add context if available
    if (context?.functionName) {
        minimal = `In \`${context.functionName}\`, ${minimal.charAt(0).toLowerCase() + minimal.slice(1)}`;
    }
    // Ensure it starts with capital letter
    minimal = minimal.charAt(0).toUpperCase() + minimal.slice(1);
    // Remove trailing period if present
    minimal = minimal.replace(/\.$/, '');
    return minimal;
}
//# sourceMappingURL=text-normalizer.js.map