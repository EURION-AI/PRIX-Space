/**
 * STRICT JSON SCHEMA VALIDATION
 *
 * Validates LLM responses against the required schema.
 * No fallback parsing. No regex parsing. No repair logic.
 * If validation fails: retry once, then skip file.
 */

export interface ReviewIssue {
  file: string
  startLine: number
  endLine: number
  severity: 'critical' | 'major' | 'minor' | 'info'
  type: 'security' | 'bug' | 'performance' | 'mutation' | 'syntax' | 'null-safety' | 'async' | 'memory' | 'best-practice'
  title: string
  summary: string
  technicalDetails: string
  impact: string
  riskLevel: string
  fixRecommendation: string
  fixPrompt: string
  confidence: number
}

export interface ReviewResponse {
  issues: ReviewIssue[]
}

/**
 * Validate ReviewResponse against strict schema
 */
export function validateReviewResponse(data: any): { valid: boolean; error?: string; parsed?: ReviewResponse } {
  try {
    if (!data || typeof data !== 'object') {
      return { valid: false, error: 'Response is not an object' }
    }

    if (!Array.isArray(data.issues)) {
      return { valid: false, error: 'Missing or invalid issues array' }
    }

    // Validate each issue
    for (const issue of data.issues) {
      const issueError = validateReviewIssue(issue)
      if (issueError) {
        return { valid: false, error: `Invalid issue: ${issueError}` }
      }
    }

    return { valid: true, parsed: data as ReviewResponse }
  } catch (e) {
    return { valid: false, error: `Validation error: ${e}` }
  }
}

/**
 * Validate individual ReviewIssue
 */
function validateReviewIssue(issue: any): string | null {
  const validSeverities = ['critical', 'major', 'minor', 'info']
  const validTypes = ['security', 'bug', 'performance', 'mutation', 'syntax', 'null-safety', 'async', 'memory', 'best-practice']

  // Required fields
  if (typeof issue.file !== 'string' || issue.file.trim().length === 0) {
    return 'Missing or empty file'
  }

  if (typeof issue.startLine !== 'number' || issue.startLine < 1) {
    return 'Invalid startLine'
  }

  if (typeof issue.endLine !== 'number' || issue.endLine < issue.startLine) {
    return 'Invalid endLine'
  }

  if (!validSeverities.includes(issue.severity)) {
    return `Invalid severity: ${issue.severity}`
  }

  if (!validTypes.includes(issue.type)) {
    return `Invalid type: ${issue.type}`
  }

  if (typeof issue.title !== 'string' || issue.title.trim().length === 0) {
    return 'Missing or empty title'
  }

  if (typeof issue.summary !== 'string' || issue.summary.trim().length === 0) {
    return 'Missing or empty summary'
  }

  if (typeof issue.technicalDetails !== 'string' || issue.technicalDetails.trim().length === 0) {
    return 'Missing or empty technicalDetails'
  }

  if (typeof issue.impact !== 'string' || issue.impact.trim().length === 0) {
    return 'Missing or empty impact'
  }

  if (typeof issue.riskLevel !== 'string' || issue.riskLevel.trim().length === 0) {
    return 'Missing or empty riskLevel'
  }

  if (typeof issue.fixRecommendation !== 'string' || issue.fixRecommendation.trim().length === 0) {
    return 'Missing or empty fixRecommendation'
  }

  if (typeof issue.fixPrompt !== 'string' || issue.fixPrompt.trim().length === 0) {
    return 'Missing or empty fixPrompt'
  }

  if (typeof issue.confidence !== 'number' || issue.confidence < 0 || issue.confidence > 1) {
    return 'Invalid confidence value'
  }

  return null
}

/**
 * Parse JSON from LLM response
 * NO REGEX PARSING - only extract from markdown code blocks if present
 */
export function parseLLMResponse(raw: string): { success: boolean; data?: ReviewResponse; error?: string } {
  // Try to extract JSON from markdown code blocks
  const jsonMatch = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
  const jsonStr = jsonMatch ? jsonMatch[1].trim() : raw.trim()

  try {
    const parsed = JSON.parse(jsonStr)
    const validation = validateReviewResponse(parsed)
    
    if (validation.valid && validation.parsed) {
      return { success: true, data: validation.parsed }
    } else {
      return { success: false, error: validation.error }
    }
  } catch (e) {
    return { success: false, error: `JSON parse error: ${e}` }
  }
}

/**
 * Parse or Retry Infrastructure Helper
 * 
 * Attempts to parse LLM response, retries once on failure.
 * No fallback parsing. No regex recovery. No malformed rendering.
 * If parsing still fails after retry: returns null (skip file).
 * 
 * @param getResponse - Function that calls LLM and returns raw response
 * @returns Parsed ReviewResponse or null if parsing fails
 */
export async function parseOrRetry(
  getResponse: () => Promise<string>
): Promise<ReviewResponse | null> {
  // First attempt
  const raw1 = await getResponse()
  const result1 = parseLLMResponse(raw1)
  
  if (result1.success && result1.data) {
    return result1.data
  }

  // Second attempt (retry once)
  const raw2 = await getResponse()
  const result2 = parseLLMResponse(raw2)
  
  if (result2.success && result2.data) {
    return result2.data
  }

  // Both attempts failed - skip file
  return null
}
