export interface ReviewIssue {
  severity:
    | 'critical'
    | 'major'
    | 'minor'
    | 'info'
    | 'error'
    | 'warning'
    | 'performance'
    | 'security'
    | 'bug'
  type:
    | 'security'
    | 'bug'
    | 'performance'
    | 'mutation'
    | 'syntax'
    | 'null-safety'
    | 'async'
    | 'memory'
    | 'best-practice'
    | 'logic'
    | 'error'
    | 'warning'
    | 'refactor'
    | 'style'
    | 'maintainability'
    | 'reliability'
    | 'usability'
    | 'accessibility'
  title: string
  description: string
  impact: string
  fix?: string
  confidence: number // 0-1
  startLine: number
  endLine: number
  evidence?: string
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

export function validateReviewResponse(data: any): {
  valid: boolean
  error?: string
  parsed?: ReviewResponse
  issuesRecovered?: number
  totalIssues?: number
} {
  try {
    if (!data || typeof data !== 'object') {
      return {valid: false, error: 'Response is not an object'}
    }

    if (!Array.isArray(data.issues)) {
      return {valid: false, error: 'Missing or invalid issues array'}
    }

    const totalIssues = data.issues.length
    const validIssues: any[] = []
    const errors: string[] = []

    for (const issue of data.issues) {
      const issueError = validateReviewIssue(issue)
      if (issueError) {
        errors.push(`Issue skipped: ${issueError}`)
      } else {
        validIssues.push(issue)
      }
    }

    if (validIssues.length === 0) {
      if (totalIssues === 0) {
        return {
          valid: true,
          parsed: {
            ...data,
            issues: [],
            confidence: typeof data.confidence === 'number' ? data.confidence : 1
          } as ReviewResponse,
          issuesRecovered: 0,
          totalIssues: 0
        }
      }
      return {
        valid: false,
        error: `No valid issues found. Errors: ${errors.join('; ')}`,
        issuesRecovered: 0,
        totalIssues
      }
    }

    const partialResponse = {
      ...data,
      issues: validIssues
    }

    return {
      valid: true,
      parsed: partialResponse as ReviewResponse,
      issuesRecovered: validIssues.length,
      totalIssues
    }
  } catch (e) {
    return {valid: false, error: `Validation error: ${e}`}
  }
}

function validateReviewIssue(issue: any): string | null {
  const validSeverities = [
    'critical',
    'major',
    'minor',
    'info',
    'error',
    'warning',
    'performance',
    'security',
    'bug'
  ]
  const validTypes = [
    'security',
    'bug',
    'performance',
    'mutation',
    'syntax',
    'null-safety',
    'async',
    'memory',
    'best-practice',
    'logic',
    'error',
    'warning',
    'refactor',
    'style',
    'maintainability',
    'reliability',
    'usability',
    'accessibility'
  ]

  if (!validSeverities.includes(issue.severity)) {
    return `Invalid severity: ${issue.severity}`
  }

  if (!validTypes.includes(issue.type)) {
    return `Invalid type: ${issue.type}`
  }

  if (typeof issue.title !== 'string' || issue.title.trim().length === 0) {
    return 'Missing or empty title'
  }

  if (
    typeof issue.description !== 'string' ||
    issue.description.trim().length === 0
  ) {
    return 'Missing or empty description'
  }

  if (typeof issue.impact !== 'string' || issue.impact.trim().length === 0) {
    return 'Missing or empty impact'
  }

  if (
    typeof issue.confidence !== 'number' ||
    issue.confidence < 0 ||
    issue.confidence > 1
  ) {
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

export function parseStructuredResponse(raw: string): {
  success: boolean
  data?: ReviewResponse
  error?: string
  parserFailed?: boolean // true = parsing errored (vs genuine no-issues)
} {
  if (!raw) {
    return {success: false, error: 'Null or empty response'}
  }

  // Strip reasoning tags emitted by reasoning-capable providers (DeepSeek, Nemotron, Qwen, etc.)
  const cleanedRaw = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .replace(/[\uFFFD]/g, '')
    .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '')
    .trim()

  if (!cleanedRaw) {
    return {success: false, error: 'Empty response after stripping reasoning tags', parserFailed: true}
  }

  let jsonStr = cleanedRaw

  // Unwrap double-encoded JSON strings returned by some OpenRouter providers
  if (jsonStr.startsWith('"') && jsonStr.endsWith('"')) {
    try {
      const unwrapped = JSON.parse(jsonStr)
      if (typeof unwrapped === 'string' && (unwrapped.includes('{') || unwrapped.includes('['))) {
        jsonStr = unwrapped.trim()
      }
    } catch {}
  }

  const jsonMatch = jsonStr.match(/```(?:json|jsonl|ndjson)?\s*([\s\S]*?)\s*```/i)
  if (jsonMatch) {
    jsonStr = jsonMatch[1].trim()
  }

  const SEVERITY_ALIASES: Record<string, ReviewIssue['severity']> = {
    critical: 'critical',
    high: 'major',
    severe: 'critical',
    blocker: 'critical',
    major: 'major',
    medium: 'minor',
    moderate: 'minor',
    minor: 'minor',
    low: 'info',
    info: 'info',
    informational: 'info',
    error: 'error',
    warning: 'warning',
    warn: 'warning',
    performance: 'performance',
    security: 'security',
    bug: 'bug'
  }

  const TYPE_ALIASES: Record<string, ReviewIssue['type']> = {
    security: 'security',
    auth: 'security',
    authorization: 'security',
    vulnerability: 'security',
    bug: 'bug',
    defect: 'bug',
    performance: 'performance',
    perf: 'performance',
    mutation: 'mutation',
    syntax: 'syntax',
    'null-safety': 'null-safety',
    null: 'null-safety',
    async: 'async',
    concurrency: 'async',
    race: 'async',
    memory: 'memory',
    'best-practice': 'best-practice',
    logic: 'logic',
    contract: 'logic',
    error: 'error',
    warning: 'warning',
    refactor: 'refactor',
    style: 'style',
    maintainability: 'maintainability',
    reliability: 'reliability',
    usability: 'usability',
    accessibility: 'accessibility'
  }

  function normalizeIssue(rawItem: any): any {
    const item = rawItem?.issue && typeof rawItem.issue === 'object' ? rawItem.issue : rawItem
    if (!item || typeof item !== 'object') return item

    const startLineRaw =
      item.startLine ?? item.start_line ?? item.line ?? item.lineNumber ?? item.line_number
    const startLineNum = Number(startLineRaw)
    const startLine = Number.isFinite(startLineNum) && startLineNum >= 1 ? Math.floor(startLineNum) : undefined

    const endLineRaw = item.endLine ?? item.end_line ?? startLine
    const endLineNum = Number(endLineRaw)
    const endLine =
      startLine !== undefined
        ? Number.isFinite(endLineNum) && endLineNum >= startLine
          ? Math.floor(endLineNum)
          : startLine
        : undefined

    const rawSeverity = typeof item.severity === 'string' ? item.severity.trim().toLowerCase() : ''
    const severity = SEVERITY_ALIASES[rawSeverity] || item.severity

    const rawType = typeof (item.type ?? item.category) === 'string'
      ? String(item.type ?? item.category).trim().toLowerCase()
      : ''
    const type = TYPE_ALIASES[rawType] || (rawSeverity === 'security' ? 'security' : 'bug')

    const title =
      typeof item.title === 'string' && item.title.trim()
        ? item.title.trim()
        : typeof item.summary === 'string' && item.summary.trim()
          ? item.summary.trim().slice(0, 120)
          : undefined

    const description =
      typeof (item.description ?? item.message ?? item.explanation ?? item.detail) === 'string'
        ? String(item.description ?? item.message ?? item.explanation ?? item.detail).trim()
        : title

    const impact =
      typeof item.impact === 'string' && item.impact.trim()
        ? item.impact.trim()
        : description
          ? description.slice(0, 220)
          : undefined

    let confidence = item.confidence
    if (typeof confidence === 'string') {
      const c = confidence.trim().toLowerCase()
      if (c === 'high') confidence = 0.9
      else if (c === 'medium' || c === 'med') confidence = 0.7
      else if (c === 'low') confidence = 0.4
      else {
        const parsedNum = Number(c)
        confidence = Number.isFinite(parsedNum) ? parsedNum : 0.7
      }
    }
    if (typeof confidence === 'number' && confidence > 1 && confidence <= 100) {
      confidence = confidence / 100
    }
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      confidence = 0.7
    }

    const fix =
      typeof (item.fix ?? item.suggestion ?? item.recommendation ?? item.remedy) === 'string'
        ? String(item.fix ?? item.suggestion ?? item.recommendation ?? item.remedy)
        : undefined

    const evidence =
      typeof item.evidence === 'string' && item.evidence.trim()
        ? item.evidence.trim().slice(0, 240)
        : undefined

    return {
      ...item,
      severity,
      type,
      title,
      description,
      impact,
      fix,
      confidence,
      startLine,
      endLine,
      ...(evidence ? {evidence} : {})
    }
  }

  function normalizeParsed(data: any): any {
    if (Array.isArray(data)) {
      const issues = data.map(normalizeIssue)
      return {issues, confidence: 0.7}
    }
    if (data && typeof data === 'object') {
      if (Array.isArray(data.issues)) {
        return {
          ...data,
          issues: data.issues.map(normalizeIssue),
          confidence: typeof data.confidence === 'number' ? data.confidence : 0.7
        }
      }
      if (data.startLine || data.start_line || data.line || data.severity || data.title) {
        const normalized = normalizeIssue(data)
        return {issues: [normalized], confidence: normalized.confidence ?? 0.7}
      }
      const keys = Object.keys(data)
      const wrappedIssues = keys
        .map(k => (k.match(/^issue\d*$/) ? normalizeIssue(data[k]) : null))
        .filter(Boolean)
      if (wrappedIssues.length > 0) {
        return {issues: wrappedIssues, confidence: 0.7}
      }
    }
    return data
  }

  const tryCleanParse = (candidate: string): {success: boolean; data?: ReviewResponse} | null => {
    try {
      const trimmed = candidate.replace(/,\s*}/g, '}').replace(/,\s*]/g, ']').trim()
      const parsed = normalizeParsed(JSON.parse(trimmed))
      const validation = validateReviewResponse(parsed)
      if (validation.valid && validation.parsed) {
        return {success: true, data: validation.parsed}
      }
    } catch {}
    return null
  }

  // Attempt 1: Clean JSON parse BEFORE any backslash escaping (preserves valid \", \n, \t)
  const direct = tryCleanParse(jsonStr)
  if (direct) return direct

  // Attempt 2: Parse extracted NDJSON lines (one object per line) with normalization
  if (jsonStr.includes('\n')) {
    const ndjsonResult = tryParseNDJSON(jsonStr, normalizeIssue)
    if (ndjsonResult.issues.length > 0) {
      return {success: true, data: ndjsonResult}
    }
  }

  // Attempt 3: Extract balanced JSON object/array from surrounding prose
  if (!jsonMatch) {
    const objStart = cleanedRaw.indexOf('{')
    const objEnd = cleanedRaw.lastIndexOf('}')
    if (objStart !== -1 && objEnd > objStart) {
      const sliced = cleanedRaw.slice(objStart, objEnd + 1)
      const fromSlice = tryCleanParse(sliced)
      if (fromSlice) return fromSlice
    }
    const arrStart = cleanedRaw.indexOf('[')
    const arrEnd = cleanedRaw.lastIndexOf(']')
    if (arrStart !== -1 && arrEnd > arrStart) {
      const fromArr = tryCleanParse(cleanedRaw.slice(arrStart, arrEnd + 1))
      if (fromArr) return fromArr
    }
  }

  // Attempt 4: Legacy repair pass (trailing commas, unquoted keys, unescaped backslashes)
  const repairedInput = jsonStr
    .replace(/,\s*}/g, '}')
    .replace(/,\s*]/g, ']')
    .replace(/\\/g, '\\\\')
    .trim()

  try {
    const repaired = attemptJSONRepair(repairedInput)
    let parsed = JSON.parse(repaired)
    parsed = normalizeParsed(parsed)
    const validation = validateReviewResponse(parsed)

    if (validation.valid && validation.parsed) {
      return {success: true, data: validation.parsed}
    }
  } catch {}

  try {
    const partial = extractPartialIssues(cleanedRaw, normalizeIssue)
    if (partial.issues.length > 0) {
      return {success: true, data: partial}
    }
  } catch {}

  return {
    success: false,
    error: 'All parsing methods failed',
    parserFailed: true
  }
}

function attemptJSONRepair(jsonStr: string): string {
  let repaired = jsonStr
  repaired = repaired.replace(
    /([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g,
    '$1"$2"$3'
  )
  repaired = repaired.replace(
    /([{,]\s*"[^"]+"\s*:\s*)([^"\[\{\d][^,\[\{]*?)(\s*[},])/g,
    '$1"$2"$3'
  )
  repaired = repaired.replace(/\/\*[\s\S]*?\*\//g, '')
  repaired = repaired.replace(/\/\/.*$/gm, '')
  repaired = repaired.replace(/"(true|false)"/g, '$1')
  repaired = repaired.replace(/"null"/g, 'null')
  return repaired
}

function extractPartialIssues(
  raw: string,
  normalize: (item: any) => any = item => item
): ReviewResponse {
  const issues: ReviewIssue[] = []

  const sanitized = raw
    .replace(/[\uFFFD]/g, '')
    .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '')

  const ndjsonResult = tryParseNDJSON(sanitized, normalize)
  if (ndjsonResult.issues.length > 0) {
    return ndjsonResult
  }

  const issuePattern = /\{[\s\S]*?"confidence"\s*:\s*[\d.]+\s*[\s\S]*?\}/g
  const matches = sanitized.match(issuePattern)

  if (matches) {
    for (const match of matches) {
      try {
        const repairedMatch = match
          .replace(/[\uFFFD]/g, '')
          .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '')

        let rawIssue: any
        try {
          rawIssue = JSON.parse(repairedMatch)
        } catch {
          const fixed = attemptJSONRepair(repairedMatch)
          try {
            rawIssue = JSON.parse(fixed)
          } catch {
            const retry = fixed
              .replace(/\\"/g, '"')
              .replace(/\\`/g, '`')
              .replace(/"__main__\\":/g, '"__main__":')
            rawIssue = JSON.parse(retry)
          }
        }

        const issue = normalize(rawIssue.issue || rawIssue)

        if (issue.startLine && issue.severity && issue.title) {
          issues.push(issue as ReviewIssue)
        }
      } catch {}
    }
  }

  return {
    issues,
    confidence: 0.5 // Low confidence for partial extraction
  }
}

function tryParseNDJSON(
  raw: string,
  normalize: (item: any) => any = item => item
): ReviewResponse {
  const issues: ReviewIssue[] = []
  const lines = raw.split('\n')

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed === '[' || trimmed === ']' || trimmed === ',')
      continue

    const objMatch = trimmed.match(/\{.*\}/)
    if (!objMatch) continue

    const sanitizedLine = objMatch[0]
      .replace(/[\uFFFD]/g, '')
      .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '')

    try {
      let obj: any
      try {
        obj = JSON.parse(sanitizedLine)
      } catch {
        obj = JSON.parse(attemptJSONRepair(sanitizedLine))
      }
      const normalized = normalize(obj)
      if (normalized && normalized.startLine && normalized.severity && normalized.title) {
        issues.push(normalized as ReviewIssue)
      }
    } catch {}
  }

  return {issues, confidence: 0.5}
}

function generateFixDirection(issue: ReviewIssue): string | null {
  const desc = issue.description.toLowerCase()

  // Null check
  if (desc.includes('null') || desc.includes('undefined')) {
    return 'Add null/undefined checks before accessing properties or calling methods on this value.'
  }

  // Async/await
  if (
    desc.includes('async') ||
    desc.includes('await') ||
    desc.includes('promise')
  ) {
    return 'Ensure async operations are properly awaited or handled with Promise chaining.'
  }

  // Type mismatch
  if (
    desc.includes('type') ||
    desc.includes('string') ||
    desc.includes('number')
  ) {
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
  if (
    desc.includes('division') ||
    desc.includes('divide') ||
    desc.includes('/')
  ) {
    return 'Validate denominator is not zero before performing division.'
  }

  return null
}

export function renderReviewComment(
  issue: ReviewIssue,
  validationInfo?: {astValid: boolean; remedy?: string; skipImpact?: boolean}
): string {
  const severityEmoji =
    {
      critical: '🔴',
      major: '🟠',
      minor: '🟡',
      info: '🔵',
      error: '🔴',
      warning: '🟠',
      performance: '⚡',
      security: '🔒',
      bug: '🐛'
    }[issue.severity] || '⚪'

  const severityLabel =
    {
      critical: 'Critical',
      major: 'Major',
      minor: 'Minor',
      info: 'Info',
      error: 'Error',
      warning: 'Warning',
      performance: 'Performance',
      security: 'Security',
      bug: 'Bug'
    }[issue.severity] || 'Unknown'

  const confidenceLevel =
    issue.confidence >= 0.8
      ? 'High'
      : issue.confidence >= 0.5
        ? 'Medium'
        : 'Low'
  const confidenceEmoji =
    issue.confidence >= 0.8 ? '✅' : issue.confidence >= 0.5 ? '⚠️' : '❌'
  const confidencePercent = Math.round(issue.confidence * 100)

  // PROMINENT confidence display at the top
  let markdown = `${severityEmoji} ${issue.type} | ${severityLabel}\n\n*${issue.title}*\n\n${issue.description}\n\n**Confidence:** ${confidenceEmoji} **${confidenceLevel}** (${confidencePercent}%)\n`

  // Add risk level based on severity and confidence
  const riskLevel =
    issue.severity === 'critical' && issue.confidence >= 0.8
      ? '🔴 HIGH RISK'
      : issue.severity === 'major' && issue.confidence >= 0.7
        ? '🟠 MEDIUM RISK'
        : issue.severity === 'critical' && issue.confidence < 0.7
          ? '🟠 MEDIUM RISK'
          : '🟡 LOW RISK'

  markdown += `**Risk:** ${riskLevel}\n\n`

  if (validationInfo) {
    const validationStatus = validationInfo.astValid
      ? '✅ Validated'
      : '⚠️ Unvalidated'
    markdown += `**Validated:** ${validationStatus}\n\n`
  }

  if (issue.impact && !validationInfo?.skipImpact) {
    markdown += `---\n\n### 💡 Why this matters\n\n${issue.impact}\n\n---\n\n`
  }

  // EXTREMELY SAFE FIXES ONLY: Only show for high-confidence, AST-validated, simple issues
  const isSafeFixType = [
    'null check',
    'missing await',
    'typo',
    'condition',
    'unused variable'
  ].some(
    safe =>
      issue.title.toLowerCase().includes(safe) ||
      issue.description.toLowerCase().includes(safe)
  )
  const isExtremelySafe =
    issue.fix &&
    validationInfo?.astValid &&
    issue.confidence >= 0.9 &&
    issue.severity !== 'critical' &&
    isSafeFixType

  if (isExtremelySafe) {
    markdown += `<details>\n<summary>🛠 Suggested Fix</summary>\n\n\`\`\`diff\n${issue.fix}\n\`\`\`\n\n</details>\n\n---\n\n`
  }

  if (validationInfo) {
    const validationStatus = validationInfo.astValid
      ? '✅ AST validation passed'
      : '❌ AST validation failed'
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
