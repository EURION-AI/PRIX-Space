/**
 * TEXT NORMALIZER FOR PREMIUM AI OUTPUT
 * 
 * Handles text processing and normalization for the richer schema structure.
 * Ensures consistent, professional formatting for premium AI review output.
 */

export interface NormalizedText {
  clean: string
  length: number
  wordCount: number
}

/**
 * Normalize review language for professional output
 */
export function normalizeReviewLanguage(text: string): string {
  if (!text || typeof text !== 'string') {
    return ''
  }

  return text
    .trim()
    // Remove excessive whitespace
    .replace(/\s+/g, ' ')
    // Fix common formatting issues
    .replace(/\b(its)\b/gi, "it's") // Common contraction fix
    .replace(/\b(your)\b/gi, "your") // Keep your vs you're distinction
    .replace(/\b(there)\b/gi, "there") // Keep there/their/they're distinction
    // Ensure proper capitalization for technical terms
    .replace(/\bjavascript\b/gi, 'JavaScript')
    .replace(/\btypescript\b/gi, 'TypeScript')
    .replace(/\breact\b/gi, 'React')
    .replace(/\bnode\.?js\b/gi, 'Node.js')
    .replace(/\bapi\b/gi, 'API')
    .replace(/\bui\b/gi, 'UI')
    .replace(/\bugx\b/gi, 'UX')
    // Remove redundant phrases that LLMs sometimes add
    .replace(/\b(the )?(developer|programmer|coder) (should|needs to|must)\b/gi, '')
    .replace(/\b(it is )?(important|crucial|essential) (to|that)\b/gi, '')
    .replace(/\b(in )?(order )?to\b/gi, '')
    // Remove filler words
    .replace(/\b(please|kindly|basically|actually|literally)\b/gi, '')
    .trim()
}

/**
 * Clean and normalize description text
 */
export function cleanDescription(text: string): string {
  const normalized = normalizeReviewLanguage(text)
  
  // Ensure it's a complete sentence
  if (normalized && !normalized.match(/[.!?]$/)) {
    return normalized + '.'
  }
  
  return normalized
}

/**
 * Generate minimal description for summaries
 */
export function generateMinimalDescription(title: string, summary: string): string {
  const cleanTitle = normalizeReviewLanguage(title)
  const cleanSummary = normalizeReviewLanguage(summary)
  
  // If summary is too similar to title, just use title
  if (cleanSummary.toLowerCase().includes(cleanTitle.toLowerCase()) || 
      cleanTitle.toLowerCase().includes(cleanSummary.toLowerCase())) {
    return cleanTitle
  }
  
  // Combine title and summary concisely
  return `${cleanTitle}: ${cleanSummary}`
}

/**
 * Normalize technical details for consistency
 */
export function normalizeTechnicalDetails(text: string): string {
  if (!text || typeof text !== 'string') {
    return ''
  }

  return normalizeReviewLanguage(text)
    // Ensure code references are properly formatted
    .replace(/`([^`]+)`/g, '`$1`')
    // Fix common technical phrasing
    .replace(/\b(the )?(variable|function|method|class|object)\b/gi, '$1$2')
    .replace(/\b(is )?(null|undefined|empty|missing)\b/gi, '$1$2')
    // Ensure proper technical terminology
    .replace(/\b(throw|throws|thrown)\b/gi, 'throws')
    .replace(/\b(return|returns|returned)\b/gi, 'returns')
    .replace(/\b(declare|declares|declared)\b/gi, 'declares')
    .trim()
}

/**
 * Normalize impact statements
 */
export function normalizeImpact(text: string): string {
  if (!text || typeof text !== 'string') {
    return ''
  }

  return normalizeReviewLanguage(text)
    // Ensure impact statements start with action verbs
    .replace(/^(this|the|a)\s+/i, '')
    .replace(/^(can|may|might|could)\s+/i, '')
    // Remove weak impact words
    .replace(/\b(potentially|possibly|perhaps|maybe)\b/gi, '')
    // Ensure proper impact phrasing
    .replace(/\b(cause|causes|caused)\b/gi, 'causes')
    .replace(/\b(lead|leads|led to)\b/gi, 'leads to')
    .replace(/\b(result|results|resulted in)\b/gi, 'results in')
    .trim()
}

/**
 * Normalize fix recommendations
 */
export function normalizeFixRecommendation(text: string): string {
  if (!text || typeof text !== 'string') {
    return ''
  }

  return normalizeReviewLanguage(text)
    // Ensure recommendations start with action verbs
    .replace(/^(you should|it is recommended to|consider)\s+/i, '')
    // Remove unnecessary qualifiers
    .replace(/\b(please|you might want to|it would be good to)\b/gi, '')
    // Ensure proper action phrasing
    .replace(/\b(use|utilize|employ)\b/gi, 'use')
    .replace(/\b(create|make|generate)\b/gi, 'create')
    .replace(/\b(update|modify|change)\b/gi, 'update')
    .trim()
}

/**
 * Normalize AI fix prompts
 */
export function normalizeFixPrompt(text: string): string {
  if (!text || typeof text !== 'string') {
    return ''
  }

  return normalizeReviewLanguage(text)
    // Ensure prompts are direct and executable
    .replace(/^(please|can you|could you)\s+/i, '')
    // Remove conversational filler
    .replace(/\b(hey|hi|hello)\b/gi, '')
    // Ensure proper prompt structure
    .replace(/\b(help me|assist me)\b/gi, '')
    .trim()
}

/**
 * Validate text quality metrics
 */
export function validateTextQuality(text: string, minLength: number = 10, maxLength: number = 1000): boolean {
  if (!text || typeof text !== 'string') {
    return false
  }

  const clean = normalizeReviewLanguage(text)
  const wordCount = clean.split(/\s+/).filter(word => word.length > 0).length

  return clean.length >= minLength && 
         clean.length <= maxLength && 
         wordCount >= 3 && 
         !clean.match(/^(the|this|that|it)\s*$/) // Not just filler words
}

/**
 * Get text statistics
 */
export function getTextStats(text: string): NormalizedText {
  const clean = normalizeReviewLanguage(text)
  const wordCount = clean.split(/\s+/).filter(word => word.length > 0).length

  return {
    clean,
    length: clean.length,
    wordCount
  }
}
