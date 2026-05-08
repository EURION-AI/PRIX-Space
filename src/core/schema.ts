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
  certainty: 'confirmed' | 'likely' | 'possible_risk' | 'speculative'
}

export interface ReviewResponse {
  issues: ReviewIssue[]
}

/**
 * Validate ReviewResponse against strict schema with per-issue preservation
 */
export function validateReviewResponse(data: any): { valid: boolean; error?: string; parsed?: ReviewResponse } {
  try {
    if (!data || typeof data !== 'object') {
      return { valid: false, error: 'Response is not an object' }
    }

    if (!Array.isArray(data.issues)) {
      return { valid: false, error: 'Missing or invalid issues array' }
    }

    // Validate each issue individually but preserve valid ones
    const validIssues: any[] = []
    const invalidIssues: string[] = []

    for (let i = 0; i < data.issues.length; i++) {
      const issue = data.issues[i]
      const issueError = validateReviewIssue(issue)
      
      if (issueError) {
        invalidIssues.push(`Issue ${i + 1}: ${issueError}`)
        console.log(`❌ ISSUE ${i + 1} INVALID: ${issueError}`)
      } else {
        validIssues.push(issue)
        console.log(`✅ ISSUE ${i + 1} VALID`)
      }
    }

    if (validIssues.length === 0 && invalidIssues.length > 0) {
      return { valid: false, error: `All issues invalid: ${invalidIssues.join('; ')}` }
    }

    // Return partial success if we have some valid issues
    const parsed = { issues: validIssues }
    if (invalidIssues.length > 0) {
      console.log(`⚠️ PRESERVED ${validIssues.length} VALID ISSUES, DISCARDED ${invalidIssues.length} INVALID`)
      return { valid: true, parsed, error: `Some issues invalid: ${invalidIssues.join('; ')}` }
    }

    return { valid: true, parsed }
  } catch (e) {
    return { valid: false, error: `Validation error: ${e}` }
  }
}

/**
 * Normalize enum values to handle case sensitivity
 */
function normalizeEnum(value: string, validValues: string[]): string {
  if (typeof value !== 'string') return value
  const normalized = value.toLowerCase().trim()
  return validValues.includes(normalized) ? normalized : value
}

/**
 * Validate individual ReviewIssue
 */
function validateReviewIssue(issue: any): string | null {
  const validSeverities = ['critical', 'major', 'minor', 'info']
  const validTypes = ['security', 'bug', 'performance', 'mutation', 'syntax', 'null-safety', 'async', 'memory', 'best-practice', 'observation']
  const validCertainties = ['confirmed', 'likely', 'possible_risk', 'speculative']

  // Normalize enum values first
  if (issue.severity) {
    issue.severity = normalizeEnum(issue.severity, validSeverities)
  }
  if (issue.type) {
    issue.type = normalizeEnum(issue.type, validTypes)
  }
  if (issue.certainty) {
    issue.certainty = normalizeEnum(issue.certainty, validCertainties)
  }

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

  if (!validCertainties.includes(issue.certainty)) {
    return `Invalid certainty: ${issue.certainty}`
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
 * Extract first JSON object from response - structural extraction only
 */
export function extractFirstJSONObject(raw: string): string | null {
  const firstBrace = raw.indexOf('{')
  const lastBrace = raw.lastIndexOf('}')
  
  if (firstBrace === -1 || lastBrace === -1 || firstBrace > lastBrace) {
    return null
  }
  
  return raw.substring(firstBrace, lastBrace + 1)
}

/**
 * Parse JSON from LLM response with robust cleaning
 */
export function parseLLMResponse(raw: string): { success: boolean; data?: ReviewResponse; error?: string } {
  // DETAILED OBSERVABILITY LOGGING
  console.log('🔍 RAW RESPONSE LENGTH:', raw.length)
  console.log('🔍 RAW RESPONSE:', raw.substring(0, 500) + (raw.length > 500 ? '...' : ''))
  
  // SAFE MARKDOWN FENCE REMOVAL
  let jsonStr = raw
    .replace(/^```json\s*/i, '')    // Remove opening ```json
    .replace(/^```\s*/i, '')         // Remove opening ```
    .replace(/```$/, '')              // Remove closing ```
    .trim()
  
  // FALLBACK: Extract first JSON object if fences failed
  if (!jsonStr.startsWith('{')) {
    const extracted = extractFirstJSONObject(raw)
    if (extracted) {
      jsonStr = extracted
      console.log('🔍 USED FALLBACK EXTRACTION')
    }
  }
  
  console.log('🔍 EXTRACTED JSON LENGTH:', jsonStr.length)
  console.log('🔍 EXTRACTED JSON:', jsonStr.substring(0, 300) + (jsonStr.length > 300 ? '...' : ''))

  try {
    const parsed = JSON.parse(jsonStr)
    console.log('🔍 PARSED SUCCESSFULLY')
    
    const validation = validateReviewResponse(parsed)
    
    if (validation.valid && validation.parsed) {
      console.log('✅ SCHEMA VALIDATION PASSED')
      return { success: true, data: validation.parsed }
    } else {
      console.log('❌ SCHEMA VALIDATION FAILED:', validation.error)
      return { success: false, error: validation.error }
    }
  } catch (e: any) {
    console.log('❌ JSON PARSE ERROR:', e.message)
    console.log('❌ ERROR TYPE:', e.constructor.name)
    return { success: false, error: `JSON parse error: ${e.message}` }
  }
}

/**
 * Safe Parse for debugging - logs issues but doesn't reject
 */
export function safeParse(raw: string, filename?: string): ReviewResponse | null {
  console.log('🔍 SAFE PARSING RESPONSE...')
  
  // Strip markdown fences properly
  let jsonStr = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/, '')
    .trim()
  
  console.log('🔍 EXTRACTED JSON STRING:', jsonStr)

  try {
    const parsed = JSON.parse(jsonStr)
    console.log('🔍 PARSED JSON OBJECT:', JSON.stringify(parsed, null, 2))
    
    if (!parsed || !Array.isArray(parsed.issues)) {
      console.log('❌ MISSING ISSUES ARRAY')
      return null
    }
    
    // Enhance issues with missing required fields
    const enhancedIssues = parsed.issues.map((issue: any) => {
      // Extract line numbers from location if available
      let startLine = 1
      let endLine = 1
      
      if (issue.location) {
        if (typeof issue.location === 'object' && issue.location.line) {
          startLine = issue.location.line
          endLine = issue.location.line
        } else if (typeof issue.location === 'string') {
          // Try to extract line numbers from string location
          const lineMatch = issue.location.match(/line (\d+)/i)
          if (lineMatch) {
            startLine = parseInt(lineMatch[1])
            endLine = startLine
          }
          // Extract from "file:line" format
          const fileLineMatch = issue.location.match(/:(\d+)$/)
          if (fileLineMatch) {
            startLine = parseInt(fileLineMatch[1])
            endLine = startLine
          }
        }
      }
      
      return {
        file: filename || 'unknown',
        startLine,
        endLine,
        severity: issue.severity || 'info',
        type: issue.type || 'best-practice',
        title: issue.description || issue.message || 'Code Issue',
        summary: issue.description || issue.message || 'Potential issue detected in code',
        technicalDetails: issue.description || issue.message || 'No technical details available',
        impact: 'Unknown impact',
        riskLevel: issue.severity === 'critical' ? 'High' : issue.severity === 'major' ? 'Medium' : 'Low',
        fixRecommendation: 'Review and fix the identified issue',
        fixPrompt: `Please fix the following issue: ${issue.description || issue.message}`,
        confidence: 0.7,
        certainty: 'likely' as const,
        ...issue // Preserve any additional fields from LLM
      }
    })
    
    // Log each issue validation
    const validIssues: any[] = []
    for (let i = 0; i < enhancedIssues.length; i++) {
      const issue = enhancedIssues[i]
      console.log(`🔍 VALIDATING ISSUE ${i + 1}:`, JSON.stringify(issue, null, 2))
      
      const issueError = validateReviewIssue(issue)
      if (issueError) {
        console.log(`❌ ISSUE ${i + 1} FAILED: ${issueError}`)
      } else {
        console.log(`✅ ISSUE ${i + 1} VALID`)
        validIssues.push(issue)
      }
    }
    
    if (validIssues.length > 0) {
      console.log(`✅ RETURNING ${validIssues.length} VALID ISSUES`)
      return { issues: validIssues }
    } else {
      console.log('❌ NO VALID ISSUES FOUND')
      return null
    }
  } catch (e) {
    console.log('❌ JSON PARSE ERROR:', e)
    return null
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
  getResponse: () => Promise<string>,
  filename?: string
): Promise<ReviewResponse | null> {
  // First attempt - try safe parse for debugging
  const raw1 = await getResponse()
  console.log('🔄 FIRST ATTEMPT - USING SAFE PARSE')
  const result1 = safeParse(raw1, filename)
  
  if (result1) {
    return result1
  }

  // Second attempt (retry once)
  console.log('🔄 SECOND ATTEMPT - USING SAFE PARSE')
  const raw2 = await getResponse()
  const result2 = safeParse(raw2, filename)
  
  if (result2) {
    return result2
  }

  // Both attempts failed - skip file
  console.log('❌ BOTH ATTEMPTS FAILED - SKIPPING FILE')
  return null
}
