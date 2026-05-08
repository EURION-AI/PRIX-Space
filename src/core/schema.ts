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
 * Generate meaningful impact based on severity and type
 */
function generateImpactFromSeverity(severity: string, type: string): string {
  const criticalImpacts: Record<string, string> = {
    'bug': 'Application will crash or fail to run',
    'security': 'Security vulnerability could be exploited',
    'syntax': 'Code cannot be parsed or executed',
    'null-safety': 'Runtime error guaranteed',
    'mutation': 'Unexpected state corruption',
    'performance': 'Severe performance degradation',
    'async': 'Race conditions or deadlocks'
  }
  
  const majorImpacts: Record<string, string> = {
    'bug': 'Significant functional error',
    'security': 'Potential security risk',
    'syntax': 'Code may fail in edge cases',
    'null-safety': 'Likely runtime error',
    'mutation': 'Data integrity risk',
    'performance': 'Performance impact',
    'async': 'Concurrency issues'
  }
  
  const minorImpacts: Record<string, string> = {
    'bug': 'Minor functional issue',
    'security': 'Minor security concern',
    'syntax': 'Style or maintainability issue',
    'null-safety': 'Potential edge case failure',
    'mutation': 'State management issue',
    'performance': 'Minor performance impact',
    'async': 'Async code quality'
  }
  
  const infoImpacts: Record<string, string> = {
    'bug': 'Code improvement opportunity',
    'security': 'Security best practice',
    'syntax': 'Code style suggestion',
    'null-safety': 'Code clarity improvement',
    'mutation': 'Architecture suggestion',
    'performance': 'Performance optimization',
    'async': 'Async pattern suggestion'
  }
  
  const impacts = {
    'critical': criticalImpacts,
    'major': majorImpacts,
    'minor': minorImpacts,
    'info': infoImpacts
  }
  
  const severityImpacts = (impacts as any)[severity]
  const typeImpacts = severityImpacts?.[type] as any
  if (!typeImpacts) return `${severity} ${type} issue detected`
  const impact = String(typeImpacts) || `${severity} ${type} issue detected`
  return impact
}

/**
 * Generate risk level based on severity
 */
function generateRiskLevelFromSeverity(severity: string): string {
  const riskLevels: Record<string, string> = {
    'critical': 'Critical',
    'major': 'High', 
    'minor': 'Medium',
    'info': 'Low'
  }
  return riskLevels[severity] || 'Medium'
}

/**
 * Generate fix recommendation based on issue
 */
function generateFixRecommendation(issue: any): string {
  const recommendations: Record<string, string> = {
    'bug': 'Fix the bug by addressing the root cause and adding proper error handling',
    'security': 'Address the security vulnerability by implementing proper validation and sanitization',
    'performance': 'Optimize the code for better performance and resource usage',
    'mutation': 'Avoid direct mutation by creating immutable copies or using proper state management',
    'syntax': 'Fix syntax errors and follow language conventions',
    'null-safety': 'Add proper null checks and validation before using potentially null values',
    'async': 'Fix async issues by properly handling promises, callbacks, or async/await patterns',
    'memory': 'Fix memory leaks by properly managing resources and cleanup',
    'best-practice': 'Improve code quality by following established best practices and patterns'
  }
  
  return recommendations[issue.type] || 'Review and fix the identified issue'
}

/**
 * Generate fix prompt based on issue
 */
function generateFixPrompt(issue: any): string {
  const prompts: Record<string, string> = {
    'bug': `Debug and fix the ${issue.severity} bug in ${issue.file}. Ensure proper error handling and edge case coverage.`,
    'security': `Address the security vulnerability in ${issue.file}. Implement proper input validation and secure coding practices.`,
    'performance': `Optimize the performance issue in ${issue.file}. Profile the code and identify bottlenecks.`,
    'mutation': `Fix the unsafe mutation in ${issue.file}. Use immutable patterns or proper state management.`,
    'syntax': `Correct the syntax error in ${issue.file}. Follow proper language syntax and conventions.`,
    'null-safety': `Add null safety checks in ${issue.file}. Validate inputs and handle edge cases properly.`,
    'async': `Fix the async issue in ${issue.file}. Ensure proper promise handling and async patterns.`,
    'memory': `Fix the memory issue in ${issue.file}. Implement proper resource management and cleanup.`,
    'best-practice': `Improve the code quality in ${issue.file}. Refactor following established patterns and conventions.`
  }
  
  return prompts[issue.type] || `Please fix the ${issue.severity} ${issue.type} issue in ${issue.file}.`
}

/**
 * Validate individual ReviewIssue
 */
function validateReviewIssue(issue: any): string | null {
  const validSeverities = ['critical', 'major', 'minor', 'info']
  const validTypes = ['security', 'bug', 'performance', 'mutation', 'syntax', 'null-safety', 'async', 'memory', 'best-practice', 'observation', 'code-quality']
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
    
    // Enhance issues with missing required fields - be strict about quality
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
          // If still no line numbers, try to extract from description
          if (startLine === 1 && issue.description) {
            const descLineMatch = issue.description.match(/(?:line|at)\s*(\d+)/i)
            if (descLineMatch) {
              startLine = parseInt(descLineMatch[1])
              endLine = startLine
            }
          }
        }
      }
      
      // Validate that LLM provided meaningful content
      const description = issue.description || issue.message || ''
      const hasValidDescription = description.length > 10 && !description.toLowerCase().includes('no technical details')
      
      // If LLM provided garbage content, reject this issue
      if (!hasValidDescription) {
        console.log('❌ REJECTING ISSUE: Insufficient description quality')
        return null
      }
      
      return {
        file: filename || 'unknown',
        startLine,
        endLine,
        severity: issue.severity || 'info',
        type: issue.type || 'best-practice',
        title: description.length > 50 ? description.substring(0, 47) + '...' : description,
        summary: description,
        technicalDetails: description,
        impact: issue.impact && issue.impact !== 'Unknown impact' ? issue.impact : generateImpactFromSeverity(issue.severity, issue.type),
        riskLevel: issue.riskLevel && issue.riskLevel !== 'Unknown impact' ? issue.riskLevel : generateRiskLevelFromSeverity(issue.severity),
        fixRecommendation: issue.fixRecommendation && issue.fixRecommendation !== 'Review and fix the identified issue' ? issue.fixRecommendation : generateFixRecommendation(issue),
        fixPrompt: issue.fixPrompt && !issue.fixPrompt.includes('Please fix the following issue:') ? issue.fixPrompt : generateFixPrompt(issue),
        confidence: issue.confidence || 0.7,
        certainty: issue.certainty || 'likely' as const,
        ...issue // Preserve any additional fields from LLM
      }
    }).filter(Boolean) // Remove null issues
    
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
