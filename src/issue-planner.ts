/**
 * Issue Planning System for Prix AI
 *
 * A multi-stage selective retrieval pipeline for generating implementation plans
 * Optimized for low token usage, fast execution, and actionable engineering plans.
 */

import {octokit} from './octokit'
import {Bot, Ids} from './bot'
import {Options} from './options'
import {trackEvent, trackError} from './analytics/events'
import {
  isGeneratedFile,
  generateIgnoredFileNotice,
  logIgnoredFile,
  logTokenSavings,
  resetFilterMetrics,
  isDiffTooLarge
} from './generated-filter'

// =============================================================================
// TYPES AND INTERFACES
// =============================================================================

export type PlanTier = 'free' | 'starter' | 'pro' | 'pro_plus' | 'team'

export interface PlanTierLimits {
  maxPhases: number
  maxFiles: number
  maxChars: number
  maxRetrievalRounds: number
  enableContextExpansion: boolean
  enableAdvancedAnalysis: boolean
}

export interface RepositoryStructure {
  folders: string[]
  files: string[]
  extensions: string[]
  packageJson: any
  frameworkHints: string[]
  rootFiles: string[]
}

export interface RelevantFilePrediction {
  path: string
  confidence: 'high' | 'medium' | 'low'
  reasoning: string
}

export interface FileContent {
  path: string
  content: string
  size: number
}

export interface ImplementationPlan {
  complexity: 'Low' | 'Medium' | 'High'
  estimatedScope: {
    filesAffected: number
    effort: string
    riskLevel: string
  }
  understanding: string
  relevantAreas: string[]
  phases: PlanPhase[]
  testingChecklist: string[]
  aiPrompts: string[]
  rawMarkdown?: string // Store raw AI markdown for direct formatting
}

export interface PlanPhase {
  title: string
  purpose: string
  tasks: string[]
  risks: string[]
}

export interface PlanningMetrics {
  filesRetrieved: number
  tokenEstimate: number
  retrievalRounds: number
  executionDuration: number
  tier: PlanTier
}

// =============================================================================
// TIER LIMITS (REDESIGNED FOR TOKEN EFFICIENCY)
// =============================================================================

export const TIER_LIMITS: Record<PlanTier, PlanTierLimits> = {
  free: {
    maxPhases: 1,
    maxFiles: 5,
    maxChars: 30000,
    maxRetrievalRounds: 1,
    enableContextExpansion: false,
    enableAdvancedAnalysis: false
  },
  starter: {
    maxPhases: 2,
    maxFiles: 10,
    maxChars: 75000,
    maxRetrievalRounds: 2,
    enableContextExpansion: true,
    enableAdvancedAnalysis: false
  },
  pro: {
    maxPhases: 5,
    maxFiles: 15,
    maxChars: 100000,
    maxRetrievalRounds: 3,
    enableContextExpansion: true,
    enableAdvancedAnalysis: true
  },
  get pro_plus(){return this.pro},
  get team(){return this.pro}
}

// =============================================================================
// HARD TOKEN BUDGET SYSTEM (NEW)
// =============================================================================

export const TOKEN_BUDGET = {
  MAX_CONTEXT_TOKENS: 3500,
  MAX_RETRIEVED_FILES: 5,
  MAX_FILE_CHARS: 2000,
  MAX_SNIPPET_LINES: 80,
  MAX_RETRIES: 1,
  MAX_SUMMARY_CHARS: 300,
  MAX_SYMBOLS_PER_FILE: 10,
  MAX_EXPANDED_TOKENS: 5000,
  MAX_EXPANSION_DEPTH: 1,
  CACHE_TTL_MS: 60 * 60 * 1000, // 1 hour TTL
  MAX_OUTPUT_TOKENS: 1800 // Hard limit on AI output to prevent rambling
} as const

// =============================================================================
// SMART TRUNCATION (NEW)
// =============================================================================

/**
 * Smart truncation that cuts at nearest function boundary, export, class, or JSX block
 * instead of blindly truncating at character limit which can cut syntax midway
 */
export const smartTruncate = (content: string, maxLength: number): string => {
  if (content.length <= maxLength) {
    return content
  }

  const truncated = content.substring(0, maxLength)

  // Look for the nearest safe boundary before the truncation point
  const boundaries = [
    /\nexport\s+(?:const|function|class|interface)\s+\w+/g, // Export statements
    /\nfunction\s+\w+\s*\(/g, // Function declarations
    /\nconst\s+\w+\s*=\s*(?:async\s+)?\(?/g, // Const function assignments
    /\nclass\s+\w+/g, // Class declarations
    /\ninterface\s+\w+/g, // Interface declarations
    /\n\/\*\*[\s\S]*?\*\//g, // JSDoc comments
    /\n\/\/.*$/gm, // Single-line comments
    /\n\s*\n/g // Blank lines
  ]

  let bestMatchIndex = -1
  let bestMatch = ''

  // Search for the last occurrence of any boundary before the truncation point
  for (const boundary of boundaries) {
    let match
    const regex = new RegExp(boundary.source, boundary.flags)
    while ((match = regex.exec(truncated)) !== null) {
      if (match.index > bestMatchIndex && match.index < maxLength - 100) {
        bestMatchIndex = match.index
        bestMatch = match[0]
      }
    }
  }

  // If we found a good boundary, truncate there
  if (bestMatchIndex > 0) {
    return (
      content.substring(0, bestMatchIndex) + '\n... [truncated at boundary]'
    )
  }

  // Fallback: try to truncate at the last newline
  const lastNewline = truncated.lastIndexOf('\n')
  if (lastNewline > maxLength - 200) {
    return content.substring(0, lastNewline) + '\n... [truncated]'
  }

  // Final fallback: blind truncation
  return truncated + '\n... [truncated]'
}

// =============================================================================
// SEMANTIC SUMMARIZATION (NEW)
// =============================================================================

export interface FileSummary {
  path: string
  summary: string
  symbols: string[]
  estimatedLines: number
  semanticRole?: string
  dependencies?: string[]
  uiElements?: string[]
  dataFlow?: string[]
}

/**
 * Generate semantic summary of a file using AST analysis with ts-morph
 * Extracts JSX tags, React hooks, exports, fetch calls, route handlers, state usage, props, API calls, context usage
 */
let sharedTsMorphProject: any = null

async function getSharedTsMorphProject() {
  if (!sharedTsMorphProject) {
    const tsMorph = await import('ts-morph')
    sharedTsMorphProject = new tsMorph.Project({
      useInMemoryFileSystem: true
    })
  }
  return sharedTsMorphProject
}

export const generateFileSummary = async (
  content: string,
  path: string
): Promise<FileSummary> => {
  const lines = content.split('\n')
  const symbols: string[] = []
  const dependencies: string[] = []
  const uiElements: string[] = []
  const dataFlow: string[] = []
  const reactHooks: string[] = []
  const apiCalls: string[] = []
  const contextUsage: string[] = []

  try {
    // Try to use ts-morph for TypeScript/JavaScript files
    if (
      path.endsWith('.ts') ||
      path.endsWith('.tsx') ||
      path.endsWith('.js') ||
      path.endsWith('.jsx')
    ) {
      const tsMorph = await import('ts-morph')
      const {SyntaxKind} = tsMorph
      const project = await getSharedTsMorphProject()

      // Create a temporary source file (overwrite if path already cached)
      const sourceFile = project.createSourceFile(path, content, {
        overwrite: true
      })

      // Extract exports
      const exportDeclarations = sourceFile.getExportDeclarations()
      for (const exportDecl of exportDeclarations) {
        const moduleSpecifier = exportDecl.getModuleSpecifierValue()
        if (moduleSpecifier) dependencies.push(moduleSpecifier)
      }

      // Extract functions and classes
      const functions = sourceFile.getFunctions()
      const classes = sourceFile.getClasses()
      const interfaces = sourceFile.getInterfaces()

      functions.forEach((fn: any) => {
        const name = fn.getName()
        if (name) symbols.push(name)

        // Check for async functions (potential API calls)
        if (fn.isAsync()) {
          dataFlow.push(`async function: ${name}`)
        }

        // Check for fetch calls inside functions
        fn.getDescendantsOfKind(SyntaxKind.CallExpression).forEach(
          (callExpr: any) => {
            const expr = callExpr.getExpression().getText()
            if (
              expr === 'fetch' ||
              expr.includes('axios') ||
              expr.includes('request')
            ) {
              apiCalls.push(`${name} calls ${expr}`)
            }
          }
        )
      })

      classes.forEach((cls: any) => {
        const name = cls.getName()
        if (name) symbols.push(name)

        // Check for React components (extends Component or has JSX)
        const isReactComponent =
          cls.getExtends()?.getText().includes('Component') ||
          sourceFile.getDescendantsOfKind(SyntaxKind.JsxElement).length > 0

        if (isReactComponent) {
          dataFlow.push(`React component: ${name}`)
        }
      })

      interfaces.forEach((iface: any) => {
        const name = iface.getName()
        if (name) symbols.push(name)
      })

      // Extract React hooks
      sourceFile
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .forEach((callExpr: any) => {
          const expr = callExpr.getExpression().getText()
          if (
            expr.startsWith('use') &&
            expr.length > 3 &&
            expr[3] === expr[3].toUpperCase()
          ) {
            reactHooks.push(expr)
          }
        })

      // Extract JSX tags (for React components)
      if (path.endsWith('.tsx') || path.endsWith('.jsx')) {
        const jsxElements = sourceFile.getDescendantsOfKind(
          SyntaxKind.JsxSelfClosingElement
        )
        const jsxOpeningElements = sourceFile.getDescendantsOfKind(
          SyntaxKind.JsxOpeningElement
        )

        const allJsxElements = [...jsxElements, ...jsxOpeningElements]
        const uniqueTags = new Set<string>()

        allJsxElements.forEach((jsx: any) => {
          const tagName = jsx.getTagNameNode().getText()
          // Only include custom components (capitalized) or common UI elements
          if (
            tagName[0] === tagName[0].toUpperCase() ||
            [
              'Button',
              'Input',
              'Form',
              'Modal',
              'Card',
              'Nav',
              'Header',
              'Footer',
              'Sidebar'
            ].includes(tagName)
          ) {
            uniqueTags.add(tagName)
          }
        })

        uiElements.push(...Array.from(uniqueTags))
      }

      // Extract context usage
      sourceFile
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .forEach((callExpr: any) => {
          const expr = callExpr.getExpression().getText()
          if (
            expr.includes('Context') ||
            expr.includes('createContext') ||
            expr.includes('useContext')
          ) {
            contextUsage.push(expr)
          }
        })

      // Extract variable declarations for state management
      sourceFile.getVariableStatements().forEach((varStmt: any) => {
        varStmt.getDeclarations().forEach((decl: any) => {
          const name = decl.getName()
          const type = decl.getTypeNode()?.getText()
          if (type?.includes('useState') || type?.includes('useReducer')) {
            dataFlow.push(`state: ${name}`)
          }
        })
      })

      // Dispose ts-morph project to prevent memory leak
      try { project.removeSourceFile(sourceFile) } catch {}
    }
  } catch (error) {
    // Fallback to regex-based extraction if ts-morph fails
    console.log('[SUMMARY] ts-morph failed, using fallback for:', path, error)

    // Extract symbols (component names, functions, exports)
    for (const line of lines) {
      const exportMatch = line.match(
        /export\s+(?:const|function|class|interface)\s+(\w+)/
      )
      if (exportMatch) symbols.push(exportMatch[1])

      const componentMatch = line.match(
        /function\s+(\w+)\s*\(|const\s+(\w+)\s*=/
      )
      if (componentMatch) {
        const name = componentMatch[1] || componentMatch[2]
        if (name && name[0] === name[0].toUpperCase()) symbols.push(name)
      }

      // Extract React hooks
      const hookMatch = line.match(/(use\w+)\(/)
      if (hookMatch) reactHooks.push(hookMatch[1])

      // Extract fetch calls
      if (
        line.includes('fetch(') ||
        line.includes('axios.') ||
        line.includes('request(')
      ) {
        apiCalls.push('API call detected')
      }
    }
  }

  // Determine semantic role
  let semanticRole = 'module'
  const filename = path.split('/').pop() || path
  const lowerPath = path.toLowerCase()

  if (lowerPath.includes('/components/') || lowerPath.includes('/component/')) {
    semanticRole = 'ui-component'
  } else if (lowerPath.includes('/pages/') || lowerPath.includes('/page/')) {
    semanticRole = 'page'
  } else if (lowerPath.includes('/hooks/') || filename.includes('use')) {
    semanticRole = 'react-hook'
  } else if (lowerPath.includes('/api/') || lowerPath.includes('/routes/')) {
    semanticRole = 'api-handler'
  } else if (lowerPath.includes('/utils/') || lowerPath.includes('/helpers/')) {
    semanticRole = 'utility'
  } else if (lowerPath.includes('/services/') || lowerPath.includes('/lib/')) {
    semanticRole = 'service'
  } else if (filename.includes('api') || filename.includes('route')) {
    semanticRole = 'api-handler'
  } else if (reactHooks.length > 0) {
    semanticRole = 'react-hook'
  } else if (uiElements.length > 0) {
    semanticRole = 'ui-component'
  }

  // Build comprehensive summary
  const summaryParts: string[] = []

  if (semanticRole !== 'module') {
    summaryParts.push(`${semanticRole.replace('-', ' ')}`)
  }

  if (symbols.length > 0) {
    summaryParts.push(`exports: ${symbols.slice(0, 5).join(', ')}`)
  }

  if (reactHooks.length > 0) {
    summaryParts.push(`hooks: ${reactHooks.slice(0, 3).join(', ')}`)
  }

  if (uiElements.length > 0) {
    summaryParts.push(`UI: ${uiElements.slice(0, 3).join(', ')}`)
  }

  if (apiCalls.length > 0) {
    summaryParts.push(`API calls`)
  }

  if (contextUsage.length > 0) {
    summaryParts.push(`context usage`)
  }

  if (dataFlow.length > 0) {
    summaryParts.push(`manages state/data`)
  }

  const summary =
    summaryParts.length > 0
      ? summaryParts.join(' | ')
      : `File (${lines.length} lines)`

  return {
    path,
    summary: summary.substring(0, TOKEN_BUDGET.MAX_SUMMARY_CHARS),
    symbols: symbols.slice(0, TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE),
    estimatedLines: lines.length,
    semanticRole,
    dependencies: dependencies.slice(0, 10),
    uiElements: uiElements.slice(0, 10),
    dataFlow: dataFlow.slice(0, 5)
  }
}

// =============================================================================
// SPECIALIZED ISSUE MODES (NEW)
// =============================================================================

export type IssueMode =
  | 'ui'
  | 'backend'
  | 'performance'
  | 'security'
  | 'general'

export const detectIssueMode = (
  issueTitle: string,
  issueBody: string
): IssueMode => {
  const text = (issueTitle + ' ' + issueBody).toLowerCase()

  if (
    text.includes('button') ||
    text.includes('component') ||
    text.includes('layout') ||
    text.includes('responsive') ||
    text.includes('mobile') ||
    text.includes('nav')
  ) {
    return 'ui'
  }

  if (
    text.includes('api') ||
    text.includes('endpoint') ||
    text.includes('auth') ||
    text.includes('database') ||
    text.includes('server') ||
    text.includes('backend')
  ) {
    return 'backend'
  }

  if (
    text.includes('slow') ||
    text.includes('performance') ||
    text.includes('optimize') ||
    text.includes('bundle') ||
    text.includes('render') ||
    text.includes('cache')
  ) {
    return 'performance'
  }

  if (
    text.includes('security') ||
    text.includes('vulnerability') ||
    text.includes('inject') ||
    text.includes('xss') ||
    text.includes('csrf') ||
    text.includes('auth')
  ) {
    return 'security'
  }

  return 'general'
}

export const ISSUE_MODE_PROMPTS: Record<IssueMode, string> = {
  ui: 'Senior frontend engineer. Focus on components, layouts, interactions.',
  backend: 'Senior backend engineer. Focus on APIs, auth, database.',
  performance:
    'Performance specialist. Focus on bundle size, caching, queries.',
  security: 'Security engineer. Focus on injection, auth, sanitization.',
  general: 'Senior full-stack engineer. Provide implementation plan.'
}

// =============================================================================
// HEURISTIC FILE RETRIEVAL (NEW - TOKEN OPTIMIZATION)
// =============================================================================

interface FileScore {
  path: string
  score: number
  reasons: string[]
}

export const heuristicFileSelection = (
  issueTitle: string,
  issueBody: string,
  repoFiles: string[],
  issueMode: IssueMode
): string[] => {
  const text = (issueTitle + ' ' + issueBody).toLowerCase()
  const keywords = text
    .split(/\s+/)
    .filter(w => w.length > 3)
    .slice(0, 5)

  const scoredFiles: FileScore[] = repoFiles.map(filePath => {
    const lowerPath = filePath.toLowerCase()
    let score = 0
    const reasons: string[] = []

    // Score 1: Keyword match in filename/path
    for (const keyword of keywords) {
      if (lowerPath.includes(keyword)) {
        score += 10
        reasons.push(`keyword match: ${keyword}`)
      }
    }

    // Score 2: Folder relevance based on issue mode
    if (issueMode === 'ui') {
      if (
        lowerPath.includes('/components/') ||
        lowerPath.includes('/component/')
      ) {
        score += 15
        reasons.push('ui component folder')
      }
      if (lowerPath.includes('/pages/') || lowerPath.includes('/page/')) {
        score += 12
        reasons.push('ui page folder')
      }
      if (lowerPath.includes('/layouts/') || lowerPath.includes('/layout/')) {
        score += 10
        reasons.push('layout folder')
      }
      if (
        lowerPath.includes('button') ||
        lowerPath.includes('nav') ||
        lowerPath.includes('header')
      ) {
        score += 8
        reasons.push('ui-related keyword')
      }
    } else if (issueMode === 'backend') {
      if (lowerPath.includes('api')) {
        score += 15
        reasons.push('api folder')
      }
      if (lowerPath.includes('auth')) {
        score += 12
        reasons.push('auth folder')
      }
      if (lowerPath.includes('db') || lowerPath.includes('model')) {
        score += 10
        reasons.push('database folder')
      }
      if (lowerPath.includes('controller') || lowerPath.includes('service')) {
        score += 8
        reasons.push('backend folder')
      }
    } else if (issueMode === 'performance') {
      if (
        lowerPath.includes('config') ||
        lowerPath.includes('webpack') ||
        lowerPath.includes('vite')
      ) {
        score += 15
        reasons.push('config folder')
      }
      if (lowerPath.includes('cache')) {
        score += 12
        reasons.push('cache folder')
      }
    } else if (issueMode === 'security') {
      if (lowerPath.includes('auth') || lowerPath.includes('middleware')) {
        score += 15
        reasons.push('security-critical folder')
      }
      if (lowerPath.includes('validation')) {
        score += 12
        reasons.push('validation folder')
      }
    }

    // Score 3: Filename patterns (root files, index files)
    const filename = filePath.split('/').pop() || ''
    if (
      filename === 'index.ts' ||
      filename === 'index.js' ||
      filename === 'index.tsx'
    ) {
      score += 5
      reasons.push('index file')
    }
    if (!filePath.includes('/')) {
      score += 3
      reasons.push('root file')
    }

    // Score 4: File extension relevance
    if (
      issueMode === 'ui' &&
      (filePath.endsWith('.tsx') || filePath.endsWith('.jsx'))
    ) {
      score += 5
      reasons.push('react component extension')
    }
    if (
      issueMode === 'backend' &&
      (filePath.endsWith('.ts') || filePath.endsWith('.js'))
    ) {
      score += 3
      reasons.push('backend extension')
    }

    return {path: filePath, score, reasons}
  })

  // Sort by score (highest first) and return top files
  scoredFiles.sort((a, b) => b.score - a.score)

  const topFiles = scoredFiles
    .filter(f => f.score > 0) // Only return files with positive scores
    .slice(0, TOKEN_BUDGET.MAX_RETRIEVED_FILES)
    .map(f => f.path)

  console.log(
    '[HEURISTIC SELECTION] Top files:',
    topFiles.map((path, i) => ({
      rank: i + 1,
      path,
      score: scoredFiles.find(f => f.path === path)?.score,
      reasons: scoredFiles.find(f => f.path === path)?.reasons
    }))
  )

  return topFiles
}

// =============================================================================
// HALLUCINATION PROTECTION (NEW)
// =============================================================================

export const validateFileExistsInTree = (
  filePath: string,
  repoFiles: string[]
): boolean => {
  const normalizedPath = filePath.replace(/^\//, '').replace(/\\/g, '/')
  return repoFiles.some(
    f => f.replace(/^\//, '').replace(/\\/g, '/') === normalizedPath
  )
}

// =============================================================================
// TARGETED SNIPPET RETRIEVAL (NEW)
// =============================================================================

export const extractRelevantSnippet = (
  content: string,
  searchTerm: string,
  maxLines: number = TOKEN_BUDGET.MAX_SNIPPET_LINES
): string => {
  const lines = content.split('\n')
  const relevantLines: string[] = []
  const lowerSearchTerm = searchTerm.toLowerCase()

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.toLowerCase().includes(lowerSearchTerm)) {
      // Include context lines around the match
      const start = Math.max(0, i - 3)
      const end = Math.min(lines.length, i + maxLines / 2)

      for (let j = start; j < end; j++) {
        if (!relevantLines.includes(lines[j])) {
          relevantLines.push(lines[j])
        }
      }

      if (relevantLines.length >= maxLines) break
    }
  }

  return relevantLines.slice(0, maxLines).join('\n')
}

// =============================================================================
// COMPACT FALLBACK MODE (NEW)
// =============================================================================

export const generateCompactFallback = (
  issueTitle: string,
  relevantFiles: string[],
  issueMode: IssueMode
): string => {
  const mode = issueMode
  let suggestedAreas: string[] = []

  if (mode === 'ui') {
    suggestedAreas = [
      'components',
      'layouts',
      'navigation',
      'shared UI elements'
    ]
  } else if (mode === 'backend') {
    suggestedAreas = ['API routes', 'controllers', 'models', 'middleware']
  } else if (mode === 'performance') {
    suggestedAreas = [
      'rendering logic',
      'database queries',
      'bundle configuration',
      'caching'
    ]
  } else if (mode === 'security') {
    suggestedAreas = [
      'input validation',
      'authentication flows',
      'API endpoints',
      'data sanitization'
    ]
  } else {
    suggestedAreas = relevantFiles.slice(0, 3)
  }

  return `## Compact Implementation Plan

**Likely Affected Areas:**
${suggestedAreas.map(area => `- ${area}`).join('\n')}

**Suggested Tasks:**
- Analyze the issue requirements
- Identify necessary code changes
- Update affected files
- Test the implementation
- Verify no regressions

**Suggested Search Terms:**
${relevantFiles
  .slice(0, 3)
  .map(f => f.split('/').pop())
  .join(', ')}

*Generated by Prix AI - Compact Fallback Mode*`
}

// =============================================================================
// AGENTIC PROMPT GENERATION (NEW)
// =============================================================================

export const generateAgenticPlanningPrompt = (
  issueTitle: string,
  issueBody: string,
  fileSummaries: FileSummary[],
  issueMode: IssueMode
): string => {
  const modePrompt = ISSUE_MODE_PROMPTS[issueMode]

  const summaryContext = fileSummaries
    .map(f => `- ${f.path}: ${f.summary}`)
    .join('\n')

  return `${modePrompt}

Issue: ${issueTitle}
Description: ${issueBody}

Files:
${summaryContext}

IMPORTANT: Return your response as markdown only.
DO NOT use markdown tables. Use headings and bullet lists instead.
DO NOT return JSON. Return plain markdown format.

Include these sections in order:
1. Understanding (brief explanation of the issue)
2. Affected files (list)
3. Implementation phases (as headings with bullet lists, not tables)
   - For EACH phase, include a code block with the specific AI prompt to execute that phase
   - Format: "### Phase X: [Title]" then tasks/risks, then "\`\`\`" followed by the AI prompt for that phase
4. Risks (bullet list)
5. Testing checklist (bullet list)
6. Combined AI Prompt (final code block with a comprehensive prompt that combines all phases)

CRITICAL - AI Prompt Format:
- Each phase MUST have its own code block with a specific, detailed AI prompt to execute just that phase
- The phase prompt should be actionable and specific (e.g., "You are a code scanner. Go through the codebase and find all static buttons...")
- At the end, include a "### Combined AI Prompt" section with a single comprehensive prompt that combines all phases
- The combined prompt should allow the user to solve the entire issue in one go by pasting it to an AI

Example phase prompt format:
\`\`\`
You are a senior frontend developer. Your task is to [specific task]. Go through the codebase and [specific actions]. List your findings to the user.
\`\`\`

Example combined prompt format:
\`\`\`
You are a senior full-stack developer. Your task is to [overall goal]. 
Phase 1: [phase 1 task]
Phase 2: [phase 2 task]
[Additional context and instructions]
\`\`\`

Be concise. Focus on actionable tasks.`
}

// =============================================================================
// SECURITY FILTERS
// =============================================================================

export const SENSITIVE_FILE_PATTERNS = [
  /\.env$/,
  /\.env\./,
  /credentials/,
  /secret/,
  /private.*key/,
  /\.pem$/,
  /\.key$/,
  /password/,
  /token/,
  /\.aws/,
  /\.ssh/
]

export const IGNORED_PATTERNS = [
  /node_modules/,
  /dist/,
  /build/,
  /\.next/,
  /coverage/,
  /\.min\.js$/,
  /\.bundle\.js$/,
  /\.generated\./,
  /vendor/,
  /\.map$/,
  /\.snap$/,
  /__pycache__/,
  /\.pyc$/,
  /\.egg-info/,
  /target/,
  /out/,
  /\.cache/,
  /\.vscode/,
  /\.idea/,
  /\.DS_Store$/,
  /Thumbs\.db$/
]

// =============================================================================
// STAGE 1: LIGHTWEIGHT REPOSITORY MAPPING
// =============================================================================

// Simple in-memory cache for repository structures
interface CacheEntry {
  structure: RepositoryStructure
  timestamp: number
}

const repoStructureCache = new Map<string, CacheEntry>()

/**
 * Generate cache key from owner, repo, and ref
 */
const getCacheKey = (owner: string, repo: string, ref: string): string => {
  return `${owner}/${repo}/${ref}`
}

/**
 * Check if cache entry is valid (not expired)
 */
const isCacheValid = (entry: CacheEntry): boolean => {
  const now = Date.now()
  return now - entry.timestamp < TOKEN_BUDGET.CACHE_TTL_MS
}

/**
 * Collect lightweight repository structure without loading file contents
 * Uses caching to avoid expensive GitHub API calls
 */
export const mapRepositoryStructure = async (
  owner: string,
  repo: string,
  ref: string = 'HEAD'
): Promise<RepositoryStructure> => {
  const cacheKey = getCacheKey(owner, repo, ref)

  // Check cache first
  const cachedEntry = repoStructureCache.get(cacheKey)
  if (cachedEntry && isCacheValid(cachedEntry)) {
    console.log('[REPO CACHE] Using cached structure for', cacheKey)
    return cachedEntry.structure
  }

  console.log(
    '[REPO CACHE] Cache miss or expired for',
    cacheKey,
    '- fetching from GitHub'
  )

  const structure: RepositoryStructure = {
    folders: [],
    files: [],
    extensions: [],
    packageJson: null,
    frameworkHints: [],
    rootFiles: []
  }

  try {
    // Get repository tree recursively (limited depth for performance)
    const {data: tree} = await octokit.git.getTree({
      owner,
      repo,
      tree_sha: ref,
      recursive: 'true'
    })

    if (!tree.tree) {
      return structure
    }

    const extensions = new Set<string>()
    const folders = new Set<string>()

    for (const item of tree.tree) {
      // Skip ignored patterns
      if (shouldIgnorePath(item.path)) {
        continue
      }

      if (item.type === 'blob') {
        structure.files.push(item.path)

        // Track root files
        if (!item.path.includes('/')) {
          structure.rootFiles.push(item.path)
        }

        // Extract extension
        const ext = item.path.split('.').pop()
        if (ext && ext !== item.path) {
          extensions.add(`.${ext}`)
        }

        // Load package.json if found
        if (item.path === 'package.json') {
          try {
            const {data: file} = await octokit.repos.getContent({
              owner,
              repo,
              path: 'package.json',
              ref
            })
            if (!Array.isArray(file) && file.type === 'file' && file.content) {
              structure.packageJson = JSON.parse(
                Buffer.from(file.content, 'base64').toString()
              )
              structure.frameworkHints = detectFrameworkHints(
                structure.packageJson
              )
            }
          } catch (e) {
            // Ignore package.json parse errors
          }
        }
      } else if (item.type === 'tree') {
        folders.add(item.path)
      }
    }

    structure.extensions = Array.from(extensions)
    structure.folders = Array.from(folders).slice(0, 100) // Limit folders

    // Cache the result
    repoStructureCache.set(cacheKey, {
      structure,
      timestamp: Date.now()
    })

    console.log(
      '[REPO CACHE] Cached structure for',
      cacheKey,
      'with',
      structure.files.length,
      'files'
    )
  } catch (error: any) {
    console.error('Error mapping repository structure:', error.message)
  }

  return structure
}

/**
 * Clear repository structure cache (call on push events to invalidate)
 */
export const clearRepoCache = (owner?: string, repo?: string): void => {
  if (owner && repo) {
    // Clear specific repo cache
    for (const key of repoStructureCache.keys()) {
      if (key.startsWith(`${owner}/${repo}/`)) {
        repoStructureCache.delete(key)
        console.log('[REPO CACHE] Cleared cache for', key)
      }
    }
  } else {
    // Clear all cache
    repoStructureCache.clear()
    console.log('[REPO CACHE] Cleared all cache')
  }
}

/**
 * Detect framework from package.json dependencies
 */
const detectFrameworkHints = (packageJson: any): string[] => {
  const hints: string[] = []
  const deps = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies
  }

  if (deps.react) hints.push('React')
  if (deps.next) hints.push('Next.js')
  if (deps.vue) hints.push('Vue')
  if (deps.angular || deps['@angular/core']) hints.push('Angular')
  if (deps.express) hints.push('Express')
  if (deps['@nestjs/core'] || deps.nestjs) hints.push('NestJS')
  if (deps.fastify) hints.push('Fastify')
  if (deps.django || deps['djangorestframework']) hints.push('Django')
  if (deps.flask) hints.push('Flask')
  if (deps.rails) hints.push('Rails')
  if (deps['@prisma/client'] || deps.prisma) hints.push('Prisma')
  if (deps.typeorm) hints.push('TypeORM')
  if (deps.mongoose) hints.push('Mongoose')
  if (deps.sequelize) hints.push('Sequelize')
  if (deps.drizzle) hints.push('Drizzle')
  if (deps.postgres || deps.pg) hints.push('PostgreSQL')
  if (deps.redis) hints.push('Redis')
  if (deps.mongodb || deps.mongoose) hints.push('MongoDB')

  return hints
}

/**
 * Check if a path should be ignored
 */
const shouldIgnorePath = (path: string): boolean => {
  // CRITICAL: Use global generated file filter first
  if (isGeneratedFile(path)) {
    return true
  }

  // Security check
  for (const pattern of SENSITIVE_FILE_PATTERNS) {
    if (pattern.test(path)) {
      return true
    }
  }

  // Standard ignores
  for (const pattern of IGNORED_PATTERNS) {
    if (pattern.test(path)) {
      return true
    }
  }

  return false
}

// =============================================================================
// STAGE 2: RELEVANT FILE PREDICTION
// =============================================================================

/**
 * Use LLM to predict relevant files based on issue and repository structure
 */
export const predictRelevantFiles = async (
  issueTitle: string,
  issueBody: string,
  structure: RepositoryStructure,
  bot: Bot,
  limits: PlanTierLimits
): Promise<RelevantFilePrediction[]> => {
  try {
    // Build context for LLM
    const structureSummary = buildStructureSummary(structure)

    const prompt = `You are an expert code reviewer. Given a GitHub issue and repository structure, identify the most relevant files for implementing a solution.

ISSUE:
Title: ${issueTitle}
Body: ${issueBody}

REPOSITORY STRUCTURE:
${structureSummary}

FRAMEWORKS: ${structure.frameworkHints.join(', ') || 'Unknown'}

TASK:
Identify the most relevant files for this issue. Return a JSON array with:
- path: file path
- confidence: "high" | "medium" | "low"
- reasoning: brief explanation

Prioritize:
1. Files directly related to the issue
2. Core implementation files
3. Configuration/routing files
4. Test files (if relevant)

Limit to ${limits.maxFiles} files maximum.

Return ONLY valid JSON array, no markdown formatting.`

    const [response] = await bot.chat(prompt, {
      max_tokens: TOKEN_BUDGET.MAX_OUTPUT_TOKENS
    } as any)

    // Log planning-specific token usage
    console.log('TOKEN_USAGE', {
      action: 'ISSUE_PLANNING',
      model: bot.getCurrentModel(),
      planningStage: 'file_prediction',
      promptLength: prompt.length,
      responseLength: response.length,
      timestamp: new Date().toISOString()
    })

    // Parse response
    const predictions = parseLLMPredictions(response)

    // Apply limits
    return predictions.slice(0, limits.maxFiles)
  } catch (error: any) {
    console.error('Error predicting relevant files:', error.message)
    return []
  }
}

/**
 * Build concise summary of repository structure
 */
const buildStructureSummary = (structure: RepositoryStructure): string => {
  const lines: string[] = []

  lines.push(`Total files: ${structure.files.length}`)
  lines.push(`Extensions: ${structure.extensions.slice(0, 10).join(', ')}`)
  lines.push(`Main folders: ${structure.folders.slice(0, 15).join(', ')}`)

  if (structure.rootFiles.length > 0) {
    lines.push(`Root files: ${structure.rootFiles.join(', ')}`)
  }

  return lines.join('\n')
}

/**
 * Parse LLM predictions from response
 */
const parseLLMPredictions = (response: string): RelevantFilePrediction[] => {
  try {
    // Try to extract JSON from response
    const jsonMatch = response.match(/\[[\s\S]*\]/)
    if (!jsonMatch) {
      return []
    }

    const parsed = JSON.parse(jsonMatch[0])
    return Array.isArray(parsed) ? parsed : []
  } catch (error) {
    console.error('Error parsing LLM predictions:', error)
    return []
  }
}

// =============================================================================
// STAGE 3: SELECTIVE FILE RETRIEVAL
// =============================================================================

/**
 * Retrieve file contents with hard limits
 */
export const retrieveFiles = async (
  predictions: RelevantFilePrediction[],
  owner: string,
  repo: string,
  ref: string,
  limits: PlanTierLimits
): Promise<FileContent[]> => {
  const retrievedFiles: FileContent[] = []
  let totalChars = 0

  // Sort by confidence (high first)
  const sorted = predictions.sort((a, b) => {
    const confidenceOrder = {high: 0, medium: 1, low: 2}
    return confidenceOrder[a.confidence] - confidenceOrder[b.confidence]
  })

  for (const prediction of sorted) {
    // CRITICAL: Skip generated files before even fetching
    if (isGeneratedFile(prediction.path)) {
      logIgnoredFile(prediction.path, 0)
      continue
    }

    // Check limits
    if (retrievedFiles.length >= limits.maxFiles) {
      console.log(`Reached max files limit: ${limits.maxFiles}`)
      break
    }

    if (totalChars >= limits.maxChars) {
      console.log(`Reached max chars limit: ${limits.maxChars}`)
      break
    }

    try {
      const {data: file} = await octokit.repos.getContent({
        owner,
        repo,
        path: prediction.path,
        ref
      })

      if (Array.isArray(file) || file.type !== 'file' || !file.content) {
        continue
      }

      const content = Buffer.from(file.content, 'base64').toString()
      const size = content.length

      // CRITICAL: Check diff size before adding
      if (isDiffTooLarge(content)) {
        console.log(
          `Diff too large for ${prediction.path}, skipping (${size} chars)`
        )
        logIgnoredFile(prediction.path, size)
        continue
      }

      // Check if adding this file would exceed char limit
      if (totalChars + size > limits.maxChars) {
        // Truncate if needed
        const remainingChars = limits.maxChars - totalChars
        if (remainingChars > 1000) {
          retrievedFiles.push({
            path: prediction.path,
            content: content.substring(0, remainingChars),
            size: remainingChars
          })
          totalChars = limits.maxChars
        }
        break
      }

      retrievedFiles.push({
        path: prediction.path,
        content,
        size
      })

      totalChars += size
    } catch (error: any) {
      console.error(`Error retrieving file ${prediction.path}:`, error.message)
    }
  }

  // CRITICAL: Log token savings
  logTokenSavings()

  return retrievedFiles
}

// =============================================================================
// STAGE 4: CONTEXT EXPANSION
// =============================================================================

/**
 * Expand context by analyzing imports and dependencies
 */
export const expandContext = async (
  files: FileContent[],
  owner: string,
  repo: string,
  ref: string,
  limits: PlanTierLimits,
  structure: RepositoryStructure
): Promise<FileContent[]> => {
  if (!limits.enableContextExpansion) {
    return files
  }

  const expandedFiles = [...files]
  const importedPaths = new Set<string>()
  let totalExpandedChars = 0

  // Extract imports from retrieved files (depth 1 only - don't recursively expand)
  for (const file of files) {
    const imports = extractImports(file.content, file.path)
    for (const imp of imports) {
      importedPaths.add(imp)
    }
  }

  // Try to resolve and retrieve imported files with safety limits
  for (const importPath of Array.from(importedPaths).slice(0, 2)) {
    if (expandedFiles.length >= limits.maxFiles) break

    // Check if adding more files would exceed expanded token budget
    if (totalExpandedChars >= TOKEN_BUDGET.MAX_EXPANDED_TOKENS) {
      console.log('[CONTEXT EXPANSION] Reached MAX_EXPANDED_TOKENS limit')
      break
    }

    const resolvedPath = resolveImportPath(importPath, structure)
    if (!resolvedPath) continue

    try {
      const {data: file} = await octokit.repos.getContent({
        owner,
        repo,
        path: resolvedPath,
        ref
      })

      if (!Array.isArray(file) && file.type === 'file' && file.content) {
        const content = Buffer.from(file.content, 'base64').toString()
        const fileSize = content.length

        // Check if this file would exceed the token budget
        if (totalExpandedChars + fileSize > TOKEN_BUDGET.MAX_EXPANDED_TOKENS) {
          console.log(
            '[CONTEXT EXPANSION] File would exceed token budget, skipping:',
            resolvedPath
          )
          continue
        }

        expandedFiles.push({
          path: resolvedPath,
          content,
          size: fileSize
        })

        totalExpandedChars += fileSize
        console.log(
          '[CONTEXT EXPANSION] Added file:',
          resolvedPath,
          'size:',
          fileSize,
          'total:',
          totalExpandedChars
        )
      }
    } catch (error) {
      // File not found or inaccessible, skip
    }
  }

  console.log('[CONTEXT EXPANSION] Summary', {
    originalFiles: files.length,
    expandedFiles: expandedFiles.length,
    totalExpandedChars,
    maxExpandedTokens: TOKEN_BUDGET.MAX_EXPANDED_TOKENS
  })

  return expandedFiles
}

/**
 * Extract import statements from file content
 */
const extractImports = (content: string, filePath: string): string[] => {
  const imports: string[] = []
  const lines = content.split('\n')

  for (const line of lines) {
    // TypeScript/JavaScript imports
    const importMatch = line.match(/import.*from ['"]([^'"]+)['"]/)
    if (importMatch) {
      imports.push(importMatch[1])
    }

    // Python imports
    const pythonMatch = line.match(/^(?:from|import)\s+(\S+)/)
    if (pythonMatch) {
      imports.push(pythonMatch[1])
    }

    // Ruby requires
    const rubyMatch = line.match(/require\s+['"]([^'"]+)['"]/)
    if (rubyMatch) {
      imports.push(rubyMatch[1])
    }
  }

  return imports
}

/**
 * Resolve import path to actual file path
 */
const resolveImportPath = (
  importPath: string,
  structure: RepositoryStructure
): string | null => {
  // Handle relative imports
  if (importPath.startsWith('./') || importPath.startsWith('../')) {
    return importPath
  }

  // Handle absolute imports (check against known files)
  const candidates = structure.files.filter(
    f =>
      f.endsWith(importPath) ||
      f.endsWith(`${importPath}.ts`) ||
      f.endsWith(`${importPath}.js`) ||
      f.endsWith(`${importPath}.tsx`) ||
      f.endsWith(`${importPath}.jsx`)
  )

  return candidates[0] || null
}

// PLAN FORMATTING
// =============================================================================

/**
 * Generate a combined AI prompt from phases
 * This creates a comprehensive prompt that combines all phases for one-shot execution
 */
const generateCombinedPromptFromPhases = (
  phases: PlanPhase[],
  understanding: string
): string => {
  const lines: string[] = []

  lines.push(
    'You are a senior full-stack developer. Your task is to implement the following issue.'
  )
  lines.push('')
  lines.push('Issue Context:')
  lines.push(understanding)
  lines.push('')
  lines.push('Please execute the implementation in the following phases:')
  lines.push('')

  phases.forEach((phase, index) => {
    lines.push(`Phase ${index + 1}: ${phase.title}`)
    lines.push(`Purpose: ${phase.purpose}`)
    if (phase.tasks.length > 0) {
      lines.push('Tasks:')
      phase.tasks.forEach(task => lines.push(`- ${task}`))
    }
    lines.push('')
  })

  lines.push('Instructions:')
  lines.push('- Go through each phase systematically')
  lines.push('- Make the necessary code changes')
  lines.push('- Test your changes')
  lines.push('- Report your progress and any issues encountered')
  lines.push('')
  lines.push('Begin implementation now.')

  return lines.join('\n')
}

/**
 * Format implementation plan as GitHub comment
 * Preserves raw markdown from AI with light header/footer
 */
export const formatPlanAsComment = (plan: ImplementationPlan): string => {
  // If raw markdown is available, use it directly (preferred)
  if (plan.rawMarkdown) {
    const header = '# 🧠 Implementation Plan\n\n'
    const footer =
      '\n\n---\n\n> If you are facing any issues, report to us at [support@prixai.xyz](mailto:support@prixai.xyz) or [https://www.prixai.xyz/feedback](https://www.prixai.xyz/feedback)\n\n*Generated by Prix AI — Autonomous Code Planning*\n\n🚀 [prixai.xyz](https://prixai.xyz)'

    // Ensure the raw markdown has a combined AI prompt section
    let processedMarkdown = plan.rawMarkdown

    // If the AI didn't generate a combined prompt, generate one from phase prompts
    if (
      !processedMarkdown.includes('### Combined AI Prompt') &&
      plan.phases.length > 0
    ) {
      const combinedPrompt = generateCombinedPromptFromPhases(
        plan.phases,
        plan.understanding
      )
      processedMarkdown +=
        '\n\n### Combined AI Prompt\n\n```\n' + combinedPrompt + '\n```'
    }

    const formatted = header + processedMarkdown + footer
    console.log('FORMATTER_OUTPUT', {
      mode: 'raw_markdown',
      length: formatted.length,
      rawLength: plan.rawMarkdown.length
    })
    return formatted
  }

  // Fallback: rebuild from parsed object (legacy mode)
  const lines: string[] = []

  lines.push('# 🧠 Implementation Plan')
  lines.push('')

  // Complexity Badge
  const complexityEmoji =
    plan.complexity === 'Low'
      ? '🟢'
      : plan.complexity === 'Medium'
        ? '🟡'
        : '🔴'
  lines.push(`**Complexity:** ${complexityEmoji} ${plan.complexity}`)
  lines.push('')

  // Estimated Scope
  lines.push('## 📊 Estimated Scope')
  lines.push('')
  lines.push('| Metric | Value |')
  lines.push('|--------|-------|')
  lines.push(`| Files Affected | ${plan.estimatedScope.filesAffected} |`)
  lines.push(`| Effort | ${plan.estimatedScope.effort} |`)
  lines.push(`| Risk Level | ${plan.estimatedScope.riskLevel} |`)
  lines.push('')

  // Understanding
  lines.push('## 🎯 Understanding')
  lines.push('')
  lines.push(plan.understanding)
  lines.push('')

  // Relevant Areas
  if (plan.relevantAreas.length > 0) {
    lines.push('## 📁 Relevant Areas')
    lines.push('')
    for (const area of plan.relevantAreas) {
      lines.push(`- \`${area}\``)
    }
    lines.push('')
  }

  // Phases
  for (const phase of plan.phases) {
    lines.push(`## 📋 Phase — ${phase.title}`)
    lines.push('')
    lines.push(`**Purpose:** ${phase.purpose}`)
    lines.push('')

    if (phase.tasks.length > 0) {
      lines.push('**Tasks:**')
      for (const task of phase.tasks) {
        lines.push(`- ${task}`)
      }
      lines.push('')
    }

    if (phase.risks.length > 0) {
      lines.push('**Risks:**')
      for (const risk of phase.risks) {
        lines.push(`- ⚠️ ${risk}`)
      }
      lines.push('')
    }
  }

  // Testing Checklist
  if (plan.testingChecklist.length > 0) {
    lines.push('## ✅ Testing Checklist')
    lines.push('')
    for (const item of plan.testingChecklist) {
      lines.push(`- [ ] ${item}`)
    }
    lines.push('')
  }

  // AI Prompts
  if (plan.aiPrompts.length > 0) {
    lines.push('## 🤖 Suggested AI Prompts')
    lines.push('')
    for (let i = 0; i < plan.aiPrompts.length; i++) {
      lines.push(`### Prompt ${i + 1}`)
      lines.push('')
      lines.push('```')
      lines.push(plan.aiPrompts[i])
      lines.push('```')
      lines.push('')
    }
  }

  // Footer
  lines.push('---')
  lines.push('')
  lines.push('> If you are facing any issues, report to us at [support@prixai.xyz](mailto:support@prixai.xyz) or [https://www.prixai.xyz/feedback](https://www.prixai.xyz/feedback)')
  lines.push('')
  lines.push('*Generated by Prix AI — Autonomous Code Planning*')
  lines.push('')
  lines.push('🚀 [prixai.xyz](https://prixai.xyz)')

  const formatted = lines.join('\n')
  console.log('FORMATTER_OUTPUT', {
    mode: 'legacy',
    length: formatted.length,
    phases: plan.phases.length
  })
  return formatted
}

// =============================================================================
// MAIN ORCHESTRATION
// =============================================================================

export interface PlanOptions {
  tier: PlanTier
  owner: string
  repo: string
  ref: string
  issueNumber: number
  issueTitle: string
  issueBody: string
}

export const generatePlan = async (
  options: PlanOptions,
  bot: Bot
): Promise<{plan: ImplementationPlan; metrics: PlanningMetrics}> => {
  // CRITICAL: Reset filter metrics at start of new plan generation
  resetFilterMetrics()

  const startTime = Date.now()
  const limits = TIER_LIMITS[options.tier]

  const metrics: PlanningMetrics = {
    filesRetrieved: 0,
    tokenEstimate: 0,
    retrievalRounds: 0,
    executionDuration: 0,
    tier: options.tier
  }

  let retryCount = 0
  const maxRetries = TOKEN_BUDGET.MAX_RETRIES
  let structure: RepositoryStructure | null = null

  try {
    // Detect issue mode for specialized handling
    const issueMode = detectIssueMode(options.issueTitle, options.issueBody)
    console.log('[ISSUE MODE]', {mode: issueMode, title: options.issueTitle})

    // Stage 1: Repository Mapping
    structure = await mapRepositoryStructure(
      options.owner,
      options.repo,
      options.ref
    )

    // Stage 2: Relevant File Prediction (TOKEN OPTIMIZATION: use heuristic for simple issues)
    let filteredPredictions: RelevantFilePrediction[]

    // Check if issue is simple enough for heuristic retrieval (skip expensive LLM)
    const isSimpleIssue =
      options.issueTitle.length < 120 &&
      structure.files.length < 50 &&
      !options.issueBody.toLowerCase().includes('architecture') &&
      !options.issueBody.toLowerCase().includes('complex')

    if (isSimpleIssue) {
      console.log(
        '[HEURISTIC RETRIEVAL] Using heuristic file selection for simple issue'
      )
      const heuristicPaths = heuristicFileSelection(
        options.issueTitle,
        options.issueBody,
        structure.files,
        issueMode
      )

      filteredPredictions = heuristicPaths.map(path => ({
        path,
        confidence: 'medium' as const,
        reasoning: 'Heuristic selection based on issue keywords'
      }))
    } else {
      console.log('[LLM RETRIEVAL] Using AI file selection for complex issue')
      const predictions = await predictRelevantFiles(
        options.issueTitle,
        options.issueBody,
        structure,
        bot,
        limits
      )
      filteredPredictions = predictions.slice(
        0,
        TOKEN_BUDGET.MAX_RETRIEVED_FILES
      )
    }

    // Stage 3: Selective File Retrieval with Hallucination Protection (PARALLEL)
    const validPredictions = filteredPredictions.filter(
      prediction =>
        structure && validateFileExistsInTree(prediction.path, structure.files)
    )

    // Limit to max files before parallel retrieval
    const predictionsToRetrieve = validPredictions.slice(
      0,
      TOKEN_BUDGET.MAX_RETRIEVED_FILES
    )

    console.log(
      '[PARALLEL RETRIEVAL] Fetching',
      predictionsToRetrieve.length,
      'files in parallel'
    )

    // Parallel file retrieval using Promise.allSettled
    const retrievalPromises = predictionsToRetrieve.map(prediction =>
      retrieveSingleFile(
        prediction.path,
        options.owner,
        options.repo,
        options.ref
      ).catch(err => {
        console.warn('[FILE RETRIEVAL ERROR]', {
          path: prediction.path,
          error: err.message
        })
        return null
      })
    )

    const results = await Promise.allSettled(retrievalPromises)

    // Process results
    const files: FileContent[] = []
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) {
        const file = result.value

        // Smart truncate content to respect token budget (cuts at function boundaries)
        if (file.content.length > TOKEN_BUDGET.MAX_FILE_CHARS) {
          file.content = smartTruncate(
            file.content,
            TOKEN_BUDGET.MAX_FILE_CHARS
          )
        }

        files.push(file)
        metrics.filesRetrieved++
      }
    }

    console.log(
      '[PARALLEL RETRIEVAL] Successfully retrieved',
      files.length,
      'files'
    )
    metrics.retrievalRounds = 1

    // Stage 4: Generate Semantic Summaries instead of full content dumps
    const fileSummaries: FileSummary[] = []
    for (const file of files) {
      const summary = await generateFileSummary(file.content, file.path)
      fileSummaries.push(summary)
    }

    // Stage 5: Generate Agentic Planning Prompt
    const planningPrompt = generateAgenticPlanningPrompt(
      options.issueTitle,
      options.issueBody,
      fileSummaries,
      issueMode
    )

    // Estimate tokens from actual prompt length (more accurate than summaries)
    metrics.tokenEstimate = Math.ceil(planningPrompt.length / 3.5)

    // Stage 6: Implementation Plan Generation with Retry Protection
    let plan: ImplementationPlan
    try {
      plan = await generateImplementationPlanWithPrompt(
        planningPrompt,
        structure,
        bot,
        limits
      )
    } catch (planErr: any) {
      console.error('[PLAN_GENERATION_RETRY]', {
        error: planErr.message,
        stack: planErr.stack,
        attempt: retryCount + 1
      })
      if (retryCount < maxRetries) {
        retryCount++
        console.warn('[RETRY] Retrying plan generation', {attempt: retryCount})
        // Use compact fallback on retry
        const relevantFilePaths = fileSummaries.map(f => f.path)
        const fallbackContent = generateCompactFallback(
          options.issueTitle,
          relevantFilePaths,
          issueMode
        )
        plan = parseFallbackPlan(fallbackContent)
      } else {
        // Final fallback
        console.error('[PLAN GENERATION FAILED] Using compact fallback')
        const relevantFilePaths = fileSummaries.map(f => f.path)
        const fallbackContent = generateCompactFallback(
          options.issueTitle,
          relevantFilePaths,
          issueMode
        )
        plan = parseFallbackPlan(fallbackContent)
      }
    }

    metrics.executionDuration = Date.now() - startTime

    return {plan, metrics}
  } catch (error: any) {
    metrics.executionDuration = Date.now() - startTime
    console.error('[PLAN GENERATION ERROR]', {
      error: error.message,
      stack: error.stack
    })

    // Final fallback on any error - use generic file list if structure not available
    const relevantFilePaths = structure?.files?.slice(0, 5) || [
      'src/',
      'components/',
      'lib/'
    ]
    const issueMode = detectIssueMode(options.issueTitle, options.issueBody)
    const fallbackContent = generateCompactFallback(
      options.issueTitle,
      relevantFilePaths,
      issueMode
    )
    const plan = parseFallbackPlan(fallbackContent)

    return {plan, metrics}
  }
}

// =============================================================================
// HELPER: Generate Implementation Plan with Agentic Prompt
// =============================================================================

const generateImplementationPlanWithPrompt = async (
  prompt: string,
  structure: RepositoryStructure,
  bot: Bot,
  limits: PlanTierLimits
): Promise<ImplementationPlan> => {
  const [response] = await bot.chat(prompt, {
    max_tokens: TOKEN_BUDGET.MAX_OUTPUT_TOKENS
  } as any)

  // Log planning-specific token usage for main plan generation
  console.log('TOKEN_USAGE', {
    action: 'ISSUE_PLANNING',
    model: bot.getCurrentModel(),
    planningStage: 'plan_generation',
    promptLength: prompt.length,
    responseLength: response.length,
    timestamp: new Date().toISOString()
  })

  // CRITICAL: Log raw AI response before any processing
  if (!response) {
    console.log('RAW_AI_RESPONSE: Null response received')
    return {
      understanding: 'Failed to generate plan due to null response',
      phases: [],
      estimatedScope: {filesAffected: 0, effort: 'Unknown', riskLevel: 'Low'},
      complexity: 'Medium',
      relevantAreas: [],
      testingChecklist: [],
      aiPrompts: []
    }
  }

  console.log('RAW_AI_RESPONSE', {
    length: response.length,
    preview: response.substring(0, 500)
  })
  console.log('RAW_RESPONSE_FULL', response)

  // Parse the LLM response into ImplementationPlan
  const plan = parsePlanResponse(response)
  console.log('PARSED_PLAN', {
    phases: plan.phases.length,
    understanding: plan.understanding.substring(0, 200)
  })
  return plan
}

// =============================================================================
// HELPER: Parse Plan Response
// =============================================================================

const parsePlanResponse = (response: string): ImplementationPlan => {
  const cleanedMarkdown = response
    .trim()
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')

  console.log('RAW_MARKDOWN_PARSED', {
    length: cleanedMarkdown.length,
    preview: cleanedMarkdown.substring(0, 300)
  })

  return {
    complexity: 'Medium',
    estimatedScope: {
      filesAffected: 5,
      effort: 'Medium',
      riskLevel: 'Medium'
    },
    understanding: cleanedMarkdown,
    relevantAreas: [],
    phases: [],
    testingChecklist: [],
    aiPrompts: [],
    rawMarkdown: cleanedMarkdown
  }
}

// =============================================================================
// HELPER: Parse Fallback Plan
// =============================================================================

const parseFallbackPlan = (fallbackContent: string): ImplementationPlan => {
  const phase = {
    title: 'Implementation',
    purpose: 'Execute the suggested tasks',
    tasks: [
      'Analyze the issue requirements',
      'Identify necessary code changes',
      'Update affected files',
      'Test the implementation'
    ],
    risks: ['Potential for regressions', 'Breaking changes in dependencies']
  }

  const combinedPrompt = `You are a senior full-stack developer. Your task is to implement the following issue.

Issue Context:
${fallbackContent}

Phase 1: Implementation
Purpose: Execute the suggested tasks
Tasks:
- Analyze the issue requirements
- Identify necessary code changes
- Update affected files
- Test the implementation

Instructions:
- Go through each phase systematically
- Make the necessary code changes
- Test your changes
- Report your progress and any issues encountered

Begin implementation now.`

  const rawMarkdown = `## Understanding

${fallbackContent}

## Phase 1: Implementation

**Purpose:** Execute the suggested tasks

**Tasks:**
- Analyze the issue requirements
- Identify necessary code changes
- Update affected files
- Test the implementation

**Risks:**
- ⚠️ Potential for regressions
- ⚠️ Breaking changes in dependencies

### Phase 1 AI Prompt

\`\`\`
You are a senior full-stack developer. Your task is to analyze the issue requirements and identify necessary code changes. Go through the codebase and list all files that need to be modified along with the specific changes required. Present your findings to the user in a clear, organized manner.
\`\`\`

## Combined AI Prompt

\`\`\`
${combinedPrompt}
\`\`\`

## Testing Checklist

- [ ] Verify the fix works as expected
- [ ] Check for regressions
- [ ] Test edge cases`

  return {
    complexity: 'Low',
    estimatedScope: {
      filesAffected: 5,
      effort: 'Medium',
      riskLevel: 'Low'
    },
    understanding: fallbackContent,
    relevantAreas: [],
    phases: [phase],
    testingChecklist: [
      'Verify the fix works as expected',
      'Check for regressions',
      'Test edge cases'
    ],
    aiPrompts: [
      'Help me implement the changes described in the issue',
      'Review my implementation for any issues'
    ],
    rawMarkdown
  }
}

// =============================================================================
// HELPER: Retrieve Single File
// =============================================================================

const retrieveSingleFile = async (
  path: string,
  owner: string,
  repo: string,
  ref: string
): Promise<FileContent> => {
  const {data} = await octokit.repos.getContent({
    owner,
    repo,
    path,
    ref
  })

  const content = Buffer.from((data as any).content, 'base64').toString('utf-8')

  return {
    path,
    content,
    size: content.length
  }
}
