/**
 * STRUCTURED OUTPUT SCHEMAS
 * 
 * This file defines JSON schemas for LLM responses to replace fragile regex parsing.
 * All LLM outputs should be validated against these schemas before use.
 */

export interface ReviewIssue {
  severity: 'critical' | 'major' | 'minor' | 'info'
  type: 'security' | 'bug' | 'performance' | 'mutation' | 'syntax' | 'null-safety' | 'async' | 'memory' | 'best-practice'
  title: string
  description: string
  impact: string
  fix?: string
  confidence: number // 0-1
  startLine: number
  endLine: number
  functionName?: string
  variableName?: string
  pattern?: string
}

export interface ReviewResponse {
  issues: ReviewIssue[]
  summary?: string
  confidence: number // Overall confidence 0-1
}

export interface FixResponse {
  fixes: Array<{
    issueId: string
    code: string
    confidence: number
    explanation?: string
  }>
}

/**
 * Validate ReviewResponse against schema
 */
export function validateReviewResponse(data: any): { valid: boolean; error?: string; parsed?: ReviewResponse } {
  try {
    if (!data || typeof data !== 'object') {
      return { valid: false, error: 'Response is not an object' }
    }

    if (!Array.isArray(data.issues)) {
      return { valid: false, error: 'Missing or invalid issues array' }
    }

    if (typeof data.confidence !== 'number' || data.confidence < 0 || data.confidence > 1) {
      return { valid: false, error: 'Invalid confidence value (must be 0-1)' }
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

  if (!validSeverities.includes(issue.severity)) {
    return `Invalid severity: ${issue.severity}`
  }

  if (!validTypes.includes(issue.type)) {
    return `Invalid type: ${issue.type}`
  }

  if (typeof issue.title !== 'string' || issue.title.trim().length === 0) {
    return 'Missing or empty title'
  }

  if (typeof issue.description !== 'string' || issue.description.trim().length === 0) {
    return 'Missing or empty description'
  }

  if (typeof issue.impact !== 'string' || issue.impact.trim().length === 0) {
    return 'Missing or empty impact'
  }

  if (typeof issue.confidence !== 'number' || issue.confidence < 0 || issue.confidence > 1) {
    return 'Invalid confidence value'
  }

  if (typeof issue.startLine !== 'number' || issue.startLine < 1) {
    return 'Invalid startLine'
  }

  if (typeof issue.endLine !== 'number' || issue.endLine < issue.startLine) {
    return 'Invalid endLine'
  }

  return null
}

/**
 * Parse JSON from LLM response with fallback to legacy format
 */
export function parseStructuredResponse(raw: string): { success: boolean; data?: ReviewResponse; error?: string } {
  // Try to extract JSON from markdown code blocks
  const jsonMatch = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
  const jsonStr = jsonMatch ? jsonMatch[1] : raw

  try {
    const parsed = JSON.parse(jsonStr)
    const validation = validateReviewResponse(parsed)
    
    if (validation.valid && validation.parsed) {
      return { success: true, data: validation.parsed }
    } else {
      return { success: false, error: validation.error }
    }
  } catch (e) {
    // If JSON parsing fails, try to parse legacy format as fallback
    return parseLegacyFormat(raw)
  }
}

/**
 * Legacy format parser as fallback
 * Parses "[startLine-endLine]: [LEVEL] | [TYPE] - [description]" format
 */
function parseLegacyFormat(raw: string): { success: boolean; data?: ReviewResponse; error?: string } {
  try {
    const lines = raw.split('\n').filter(l => l.trim())
    const issues: ReviewIssue[] = []
    
    // Regex for legacy format: "[start-end]: LEVEL | TYPE - description. IMPACT: impact"
    // Stricter version that:
    // 1. Requires - before description (prevents eating first chars)
    // 2. Uses word-boundary-like matching for level/type (no partial words)
    // 3. Only matches valid severity/type words
    // 4. Optionally captures IMPACT
    const legacyRegex = /^\[(\d+)-(\d+)\]:\s*([a-zA-Z]+)\s*\|\s*([a-zA-Z]+)\s*-\s*(.+?)(?:\.\s*IMPACT:\s*(.+))?$/i

    for (const line of lines) {
      const match = line.match(legacyRegex)
      if (match) {
        const [, start, end, p1, p2, desc, impact] = match
        const validLevels = ['critical', 'major', 'minor', 'info']

        let level = p1.toLowerCase()
        let type = p2.toLowerCase()

        if (validLevels.includes(p2.toLowerCase()) && !validLevels.includes(p1.toLowerCase())) {
          level = p2.toLowerCase()
          type = p1.toLowerCase()
        }

        issues.push({
          severity: level as any,
          type: type as any,
          title: desc.trim(),
          description: desc.trim(),
          impact: impact ? impact.trim() : 'Potential issue detected',
          confidence: 0.7, // Default confidence for legacy format
          startLine: parseInt(start, 10),
          endLine: parseInt(end, 10)
        })
      }
    }
    
    if (issues.length > 0) {
      return { 
        success: true, 
        data: { 
          issues, 
          confidence: 0.7 
        } 
      }
    }
    
    return { success: false, error: 'Could not parse legacy format' }
  } catch (e) {
    return { success: false, error: `Legacy parse error: ${e}` }
  }
}

/**
 * Generate lightweight fix direction for high-confidence simple issues
 */
function generateFixDirection(issue: ReviewIssue): string | null {
  const desc = issue.description.toLowerCase()
  const title = issue.title.toLowerCase()

  // Null check
  if (desc.includes('null') || desc.includes('undefined')) {
    return 'Add null/undefined checks before accessing properties or calling methods on this value.'
  }

  // Async/await
  if (desc.includes('async') || desc.includes('await') || desc.includes('promise')) {
    return 'Ensure async operations are properly awaited or handled with Promise chaining.'
  }

  // Type mismatch
  if (desc.includes('type') || desc.includes('string') || desc.includes('number')) {
    return 'Validate input types and add type coercion or type guards as needed.'
  }

  // Missing return
  if (desc.includes('return') || desc.includes('undefined return')) {
    return 'Ensure all code paths return a value or explicitly return undefined/null.'
  }

  // Variable not defined
  if (desc.includes('not defined') || desc.includes('reference')) {
    return 'Define the variable before use or check if it exists in scope.'
  }

  // Division by zero
  if (desc.includes('division') || desc.includes('divide') || desc.includes('/')) {
    return 'Validate denominator is not zero before performing division.'
  }

  return null
}

/**
 * Render ReviewResponse to markdown comment with PROMINENT confidence display
 */
export function renderReviewComment(issue: ReviewIssue, validationInfo?: { astValid: boolean; remedy?: string; skipImpact?: boolean }): string {
  const severityEmoji = {
    critical: '🔴',
    major: '🟠',
    minor: '🟡',
    info: '🔵'
  }[issue.severity]

  const severityLabel = {
    critical: 'Critical',
    major: 'Major',
    minor: 'Minor',
    info: 'Info'
  }[issue.severity]

  const confidenceLevel = issue.confidence >= 0.8 ? 'High' : issue.confidence >= 0.5 ? 'Medium' : 'Low'
  const confidenceEmoji = issue.confidence >= 0.8 ? '✅' : issue.confidence >= 0.5 ? '⚠️' : '❌'
  const confidencePercent = Math.round(issue.confidence * 100)

  // PROMINENT confidence display at the top
  let markdown = `${severityEmoji} ${issue.type} | ${severityLabel}\n\n*${issue.title}*\n\n${issue.description}\n\n**Confidence:** ${confidenceEmoji} **${confidenceLevel}** (${confidencePercent}%)\n`

  // Add risk level based on severity and confidence
  const riskLevel = issue.severity === 'critical' && issue.confidence >= 0.8 ? '🔴 HIGH RISK' :
                   issue.severity === 'major' && issue.confidence >= 0.7 ? '🟠 MEDIUM RISK' :
                   issue.severity === 'critical' && issue.confidence < 0.7 ? '🟠 MEDIUM RISK' :
                   '🟡 LOW RISK'
  
  markdown += `**Risk:** ${riskLevel}\n\n`

  if (validationInfo) {
    const validationStatus = validationInfo.astValid ? '✅ Validated' : '⚠️ Unvalidated'
    markdown += `**Validated:** ${validationStatus}\n\n`
  }

  if (issue.impact && !validationInfo?.skipImpact) {
    markdown += `---\n\n### 💡 Why this matters\n\n${issue.impact}\n\n---\n\n`
  }

  // EXTREMELY SAFE FIXES ONLY: Only show for high-confidence, AST-validated, simple issues
  const isSafeFixType = ['null check', 'missing await', 'typo', 'condition', 'unused variable'].some(safe =>
    issue.title.toLowerCase().includes(safe) || issue.description.toLowerCase().includes(safe)
  )
  const isExtremelySafe = (
    issue.fix &&
    validationInfo?.astValid &&
    issue.confidence >= 0.9 &&
    issue.severity !== 'critical' &&
    isSafeFixType
  )

  if (isExtremelySafe) {
    markdown += `<details>\n<summary>🛠 Suggested Fix</summary>\n\n\`\`\`diff\n${issue.fix}\n\`\`\`\n\n</details>\n\n---\n\n`
  }

  if (validationInfo) {
    const validationStatus = validationInfo.astValid ? '✅ AST validation passed' : '❌ AST validation failed'
    markdown += `<details>\n<summary>⚙️ Validation</summary>\n\n${validationStatus}\n\n</details>\n\n`
  }

  // Lightweight Suggested Fix Direction for high-confidence simple issues
  if (issue.confidence >= 0.85 && issue.severity !== 'critical' && !issue.fix) {
    const fixDirection = generateFixDirection(issue)
    if (fixDirection) {
      markdown += `<details>\n<summary>💡 Suggested Fix Direction</summary>\n\n${fixDirection}\n\n</details>\n\n`
    }
  }

  return markdown
}
