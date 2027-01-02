import {sanitizeText} from './tags'

export interface CodeContext {
  variableName?: string
  functionName?: string
  pattern?: string
}

const PROSE_STOP_WORDS = new Set([
  'original', 'into', 'also', 'this', 'that', 'from', 'with', 'rows', 'row',
  'uid', 'string', 'check', 'on', 'in', 'at', 'to', 'for', 'of', 'by', 'is',
  'are', 'was', 'be', 'it', 'its', 'the', 'and', 'or', 'not', 'no', 'all',
  'any', 'new', 'old', 'true', 'false', 'null', 'none', 'nil', 'value',
  'values', 'object', 'array', 'list', 'map', 'set', 'data', 'error', 'errors',
  'input', 'output', 'services', 'service', 'builds', 'retrying', 'increase',
  'request', 'response', 'result', 'param', 'params', 'field', 'key', 'keys',
  'file', 'line', 'code', 'func', 'function', 'method', 'class', 'user',
  'users', 'table', 'column', 'query', 'index', 'state', 'type', 'types',
  'number', 'boolean', 'int', 'float', 'str', 'dict', 'bool', 'self', 'void',
  'undefined', 'unknown', 'if', 'else', 'while', 'switch', 'case', 'return',
  'await', 'async', 'typeof', 'catch', 'try', 'throw', 'const', 'let', 'var',
  'mutated', 'mutating', 'directly', 'instead', 'before', 'after', 'inside'
])

function isPlausibleIdentifier(candidate?: string): candidate is string {
  if (!candidate || candidate.length < 3) return false
  const lower = candidate.toLowerCase()
  if (PROSE_STOP_WORDS.has(lower)) return false
  return /^[A-Za-z_$][\w$]*$/.test(candidate)
}

export function extractFunctionName(
  description: string,
  remedy?: string
): string {
  const explicitFn = description.match(/\bfunction\s+([A-Za-z_$][\w$]*)/)
  if (explicitFn && isPlausibleIdentifier(explicitFn[1])) return explicitFn[1]

  const callMatch = description.match(/\b([A-Za-z_$][\w$]*)\s*\(/)
  if (callMatch && isPlausibleIdentifier(callMatch[1])) return callMatch[1]

  // Prefer backticked identifier explicitly introduced as a function/method context
  const contextualMatch = description.match(/\b(?:in|inside|function|method|fn)\s+`([A-Za-z_$][\w$]*)`/i)
  if (contextualMatch && isPlausibleIdentifier(contextualMatch[1])) return contextualMatch[1]

  // Only treat bare backticked tokens as function names when they look like code identifiers
  for (const bm of description.matchAll(/`([A-Za-z_$][\w$]*)`/g)) {
    const tok = bm[1]
    if (isPlausibleIdentifier(tok) && /[A-Z_]/.test(tok)) return tok
  }

  if (remedy) {
    const remExplicit = remedy.match(/\bfunction\s+([A-Za-z_$][\w$]*)/)
    if (remExplicit && isPlausibleIdentifier(remExplicit[1])) return remExplicit[1]
    const remCall = remedy.match(/\b([A-Za-z_$][\w$]*)\s*\(/)
    if (remCall && isPlausibleIdentifier(remCall[1])) return remCall[1]
  }
  return ''
}

export function extractCodeContext(
  description: string,
  remedy?: string
): CodeContext {
  const context: CodeContext = {}
  const varPatterns = [
    /\bvariable\s+`?([A-Za-z_$][\w$]*)`?/i,
    /`?([A-Za-z_$][\w$]*)`?\s+is\s+undefined/i,
    /\bmutat(?:ing|e)\s+(?:the\s+)?(?:original\s+)?`?([A-Za-z_$][\w$]*)`?/i,
    /`?([A-Za-z_$][\w$]*)`?\s+object/i,
    /\boriginal\s+`([A-Za-z_$][\w$]*)`/i
  ]

  for (const pattern of varPatterns) {
    const match = description.match(pattern)
    if (match && isPlausibleIdentifier(match[1])) {
      context.variableName = match[1]
      break
    }
  }

  if (!context.variableName && remedy) {
    const remedyVars =
      remedy.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/)
    if (remedyVars && isPlausibleIdentifier(remedyVars[1])) {
      context.variableName = remedyVars[1]
    }
  }

  if (/mutat/i.test(description)) context.pattern = 'mutation'
  else if (/async|await|promise/i.test(description)) context.pattern = 'async'
  else if (/null|undefined/i.test(description)) context.pattern = 'null-safety'
  else if (/memory|leak/i.test(description)) context.pattern = 'memory'
  else if (/performance|slow|inefficient/i.test(description))
    context.pattern = 'performance'

  return context
}

export function extractSpecificIssue(description: string): {
  undefinedReference?: string
  syntaxError?: boolean
  runtimeIssue?: string
  disconnectedLogic?: boolean
} {
  const result: {
    undefinedReference?: string
    syntaxError?: boolean
    runtimeIssue?: string
    disconnectedLogic?: boolean
  } = {}

  const PROSE_UNDEFINED_WORDS = new Set([
    'behavior', 'behaviour', 'value', 'values', 'state', 'result', 'results',
    'property', 'type', 'index', 'order', 'action', 'error', 'return', 'case',
    'pointer', 'memory', 'access', 'ub', 'input', 'output', 'field', 'key'
  ])
  const undefinedMatch = description.match(
    /undefined\s+(?:function|variable|reference|identifier)\s+['`]?(\w+)['`]?/i
  ) || description.match(/undefined\s+['`](\w+)['`]/i) || description.match(/undefined\s+(\w+)/i)
  if (undefinedMatch) {
    const candidate = undefinedMatch[1]
    const wasExplicitlyQuoted = /undefined\s+(?:function|variable|reference|identifier)?\s*['`]/i.test(
      description
    )
    if (wasExplicitlyQuoted || !PROSE_UNDEFINED_WORDS.has(candidate.toLowerCase())) {
      result.undefinedReference = candidate
    }
  }

  if (
    /syntax\s+error|invalid\s+token|unexpected\s+token|parse\s+error/i.test(
      description
    )
  ) {
    result.syntaxError = true
  }

  if (
    /disconnected|unused|dead\s+code|no\s+effect|statement\s+has\s+no\s+effect/i.test(
      description
    )
  ) {
    result.disconnectedLogic = true
  }

  if (
    /runtime\s+error|will\s+(?:throw|cause|raise)|crash|exception/i.test(
      description
    )
  ) {
    result.runtimeIssue = description.replace(/runtime\s+error:?\s*/i, '').trim()
  }

  return result
}

export function generateEliteAIPrompt(
  path: string,
  functionName: string,
  context: CodeContext,
  type: string,
  rawDescription?: string
): string {
  const fileName = path.split('/').pop() || path
  const funcRef = functionName ? `\`${functionName}\`` : 'this code'
  const varRef = context.variableName ? `\`${context.variableName}\`` : null
  const specificIssue = extractSpecificIssue(rawDescription || '')

  let prompt = ''
  if (specificIssue.undefinedReference) {
    const ref = specificIssue.undefinedReference
    prompt = `In \`${fileName}\`, remove or correctly define the undefined \`${ref}\` reference.

Requirements:
- Ensure the file executes without runtime errors
- Remove disconnected statements
- Preserve existing arithmetic behavior
- Keep main execution flow intact`
  } else if (specificIssue.syntaxError) {
    prompt = `In \`${fileName}\`, fix the syntax error in ${funcRef}.

Requirements:
- Correct invalid tokens or incomplete statements
- Verify all brackets, quotes, and semicolons are balanced
- Ensure the code can parse and execute
- Preserve the intended logic`
  } else if (context.pattern === 'mutation' && varRef) {
    prompt = `In \`${fileName}\`, avoid mutating the original ${varRef} inside ${funcRef}.

Requirements:
- Return a new object instead of mutating input
- Preserve nested settings structure
- Maintain existing API behavior
- Avoid shared reference mutation`
  } else if (context.pattern === 'null-safety' && varRef) {
    prompt = `In \`${fileName}\`, add null safety checks for ${varRef} in ${funcRef}.

Requirements:
- Check if ${varRef} is defined before use
- Use optional chaining (\`?.\`) where appropriate
- Provide fallback values for undefined cases
- Prevent runtime TypeError`
  } else if (context.pattern === 'async') {
    prompt = `In \`${fileName}\`, fix async/await handling in ${funcRef}.

Requirements:
- Ensure all async operations are properly awaited
- Add try/catch for error handling
- Prevent race conditions
- Handle promise rejections`
  } else if (specificIssue.runtimeIssue) {
    prompt = `In \`${fileName}\`, fix the runtime issue in ${funcRef}: ${specificIssue.runtimeIssue}.

Requirements:
- Address the specific error condition
- Ensure error handling is in place
- Preserve the intended functionality
- Test edge cases`
  } else if (specificIssue.disconnectedLogic) {
    prompt = `In \`${fileName}\`, remove or connect the disconnected logic in ${funcRef}.

Requirements:
- Remove statements that don't contribute to the function
- Ensure all code has a clear purpose
- Maintain the main execution flow
- Preserve intended behavior`
  } else {
    const issueDetail = rawDescription ? `: ${rawDescription}` : ''
    prompt = `In \`${fileName}\`, fix the ${type} in ${funcRef}${issueDetail}.

Requirements:
- Address the specific issue described above
- Preserve existing functionality
- Ensure no regressions`
  }

  return `<details>
<summary>🤖 Prompt for AI</summary>

\`\`\`txt
${prompt}
\`\`\`

</details>`
}

/**
 * Map proof certainty (NOT severity!) to a confidence label.
 * Deterministic AST/static-analysis hits are always 'High', even when
 * severity is 'minor'.
 */
export function mapConfidence(
  _level: string,
  astValid?: boolean,
  validationConfidence?: 'strong' | 'partial' | 'failed',
  numericConfidence?: number,
  isDeterministic?: boolean
): 'High' | 'Medium' | 'Low' {
  if (isDeterministic) return 'High'
  if (typeof numericConfidence === 'number' && Number.isFinite(numericConfidence)) {
    if (numericConfidence >= 0.8) return 'High'
    if (numericConfidence >= 0.55) return 'Medium'
    return 'Low'
  }
  if (validationConfidence === 'strong' || astValid === true) return 'High'
  if (validationConfidence === 'partial') return 'Medium'
  if (validationConfidence === 'failed' || astValid === false) return 'Low'
  return 'Medium'
}

export function formatValidationCompact(
  astValid?: boolean,
  remedy?: string,
  validationConfidence?: 'strong' | 'partial' | 'failed'
): string {
  const items: string[] = []
  if (astValid === true) {
    items.push(`- **AST:** Passed`)
  } else if (astValid === false) {
    items.push(`- **AST:** Failed`)
  } else {
    items.push(`- **AST:** Not verified`)
  }

  if (remedy) {
    if (validationConfidence === 'strong') {
      items.push(`- **Auto-fix:** Available (verified)`)
    } else if (validationConfidence === 'partial') {
      items.push(`- **Auto-fix:** Available (review suggested)`)
    } else {
      items.push(`- **Auto-fix:** Available`)
    }
  } else {
    items.push(`- **Auto-fix:** Not available`)
  }

  return items.join('\n')
}

export function getIssueTypeLabel(type: string, level: string): string {
  const typeLower = type.toLowerCase()
  if (typeLower.includes('bug') || typeLower.includes('error')) return 'Bug'
  if (typeLower.includes('security')) return 'Security issue'
  if (typeLower.includes('performance')) return 'Performance issue'
  if (typeLower.includes('mutation')) return 'Object mutation'
  if (typeLower.includes('null')) return 'Null safety'
  if (typeLower.includes('async')) return 'Async issue'
  if (typeLower.includes('syntax')) return 'Syntax error'
  if (typeLower.includes('undefined')) return 'Undefined reference'
  if (typeLower.includes('runtime')) return 'Runtime error'
  if (level === 'critical') return 'Critical issue'
  if (level === 'major') return 'Major issue'
  if (level === 'minor') return 'Code issue'
  return 'Suggestion'
}

export function generateMinimalDiff(original: string, fixed: string): string {
  if (!fixed) return ''
  const cleanOriginal = sanitizeText(original).trim()
  const cleanFixed = sanitizeText(fixed).trim()
  const origLines = cleanOriginal.split('\n')
  const fixedLines = cleanFixed.split('\n')

  const diffLines: string[] = []
  let changesFound = 0

  for (let i = 0; i < Math.max(origLines.length, fixedLines.length); i++) {
    const origLine = origLines[i] || ''
    const fixedLine = fixedLines[i] || ''
    if (origLine !== fixedLine) {
      if (origLine && origLine.trim()) {
        diffLines.push(`- ${origLine}`)
        changesFound++
      }
      if (fixedLine && fixedLine.trim()) {
        diffLines.push(`+ ${fixedLine}`)
        changesFound++
      }
      if (diffLines.length >= 8) break
    }
  }

  if (changesFound === 0 && cleanFixed) {
    for (const line of cleanFixed.split('\n').slice(0, 4)) {
      if (line.trim()) diffLines.push(`+ ${line}`)
    }
  }

  return diffLines.join('\n')
}

export function generateCleanImpact(
  type: string,
  _level: string,
  context: {variableName?: string; pattern?: string; rawDescription?: string}
): string {
  const varRef = context.variableName
    ? `\`${context.variableName}\``
    : 'this value'
  const pattern = context.pattern || type.toLowerCase()
  const rawDescription = context.rawDescription || ''

  const impacts: Record<string, string> = {
    mutation: `- Runtime crash: accessing undefined throws TypeError\n- Unstable behavior: breaks execution flow`,
    'null-safety': `- Runtime crash: accessing undefined throws TypeError\n- Unstable behavior: breaks execution flow`,
    async: `- Race conditions: hard to reproduce timing bugs\n- Silent failures: errors swallowed without handling`,
    syntax: `- Build failure: code cannot execute\n- CI/CD block: pipelines will reject this commit`,
    security: `- Data exposure: unauthorized access possible\n- Compliance risk: security requirements violated`,
    performance: `- Resource waste: unnecessary computation\n- Scaling issues: problems compound under load`
  }

  if (pattern === 'mutation' || /mutat/i.test(rawDescription)) {
    return `- **Data corruption:** Mutating ${varRef} affects all references to this object\n- **Hidden bugs:** Side effects propagate silently, making debugging difficult`
  } else if (
    pattern === 'undefined' ||
    /undefined|null/i.test(rawDescription)
  ) {
    return `- **Runtime error:** This will likely trigger error at runtime or crash the UI\n- **Execution failure:** Code will not run as intended`
  } else if (pattern === 'async' || /async|await/i.test(rawDescription)) {
    return `- **Timing bugs:** Race conditions in production are hard to reproduce\n- **Silent failures:** Errors may be swallowed without proper error handling`
  } else if (
    pattern === 'syntax' ||
    /syntax|invalid|unexpected token/i.test(rawDescription)
  ) {
    return `- **Execution blocked:** Code cannot run\n- **Parse error:** Invalid syntax prevents compilation, making future changes harder`
  } else if (pattern === 'security' || /security/i.test(rawDescription)) {
    return `- **Vulnerability:** This pattern may expose sensitive data\n- **Compliance risk:** Security issues may violate regulatory requirements`
  } else if (
    pattern === 'performance' ||
    /performance|slow/i.test(rawDescription)
  ) {
    return `- **Resource waste:** Unnecessary computation consumes CPU/memory\n- **Scaling issues:** Performance problems compound under load`
  }

  return impacts[pattern] || ''
}

export function generateMasterAIPrompt(
  comments: Array<{path: string; cleanTitle: string; severity: string}>,
  maxIssues = 50,
  maxFiles = 40
): string {
  if (comments.length === 0) return ''

  const allFiles = [...new Set(comments.map(c => c.path))]
  const files = allFiles.slice(0, maxFiles)
  const omittedFiles = allFiles.length - files.length

  const issues = comments.slice(0, maxIssues).map(c => ({
    title: c.cleanTitle,
    severity: c.severity,
    file: c.path
  }))
  const omittedIssues = comments.length - issues.length

  if (files.length === 0 || issues.length === 0) return ''

  return `<details>
<summary>🤖 Master AI Prompt</summary>

\`\`\`txt
Review and fix all issues identified in this PR.

Requirements:
- Preserve existing functionality
- Maintain project coding style
- Avoid modifying unrelated logic
- Handle edge cases safely
- Ensure tests continue passing

Files requiring attention:
${files.map(f => `- ${f}`).join('\n')}${omittedFiles > 0 ? `\n- ...and ${omittedFiles} more file(s)` : ''}

Issues:
${issues.map((i, idx) => `${idx + 1}. [${i.severity.charAt(0).toUpperCase() + i.severity.slice(1)}] ${i.title} (${i.file.split('/').pop()})`).join('\n')}${omittedIssues > 0 ? `\n...and ${omittedIssues} more issue(s)` : ''}
\`\`\`

</details>`
}
