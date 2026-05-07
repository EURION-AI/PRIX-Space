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

// =============================================================================
// TYPES AND INTERFACES
// =============================================================================

export type PlanTier = 'free' | 'starter' | 'pro'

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
// TIER LIMITS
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
  }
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

/**
 * Collect lightweight repository structure without loading file contents
 */
export const mapRepositoryStructure = async (
  owner: string,
  repo: string,
  ref: string = 'HEAD'
): Promise<RepositoryStructure> => {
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
              structure.frameworkHints = detectFrameworkHints(structure.packageJson)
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

  } catch (error: any) {
    console.error('Error mapping repository structure:', error.message)
  }

  return structure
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

    const [response] = await bot.chat(prompt, {})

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
    const confidenceOrder = { high: 0, medium: 1, low: 2 }
    return confidenceOrder[a.confidence] - confidenceOrder[b.confidence]
  })

  for (const prediction of sorted) {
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

  // Extract imports from retrieved files
  for (const file of files) {
    const imports = extractImports(file.content, file.path)
    for (const imp of imports) {
      importedPaths.add(imp)
    }
  }

  // Try to resolve and retrieve imported files
  for (const importPath of Array.from(importedPaths).slice(0, 5)) {
    if (expandedFiles.length >= limits.maxFiles) break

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
        expandedFiles.push({
          path: resolvedPath,
          content,
          size: content.length
        })
      }
    } catch (error) {
      // File not found or inaccessible, skip
    }
  }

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
const resolveImportPath = (importPath: string, structure: RepositoryStructure): string | null => {
  // Handle relative imports
  if (importPath.startsWith('./') || importPath.startsWith('../')) {
    return importPath
  }

  // Handle absolute imports (check against known files)
  const candidates = structure.files.filter(f => 
    f.endsWith(importPath) || 
    f.endsWith(`${importPath}.ts`) || 
    f.endsWith(`${importPath}.js`) ||
    f.endsWith(`${importPath}.tsx`) ||
    f.endsWith(`${importPath}.jsx`)
  )

  return candidates[0] || null
}

// =============================================================================
// STAGE 5: IMPLEMENTATION PLAN GENERATION
// =============================================================================

/**
 * Generate implementation plan using LLM
 */
export const generateImplementationPlan = async (
  issueTitle: string,
  issueBody: string,
  files: FileContent[],
  structure: RepositoryStructure,
  bot: Bot,
  limits: PlanTierLimits
): Promise<ImplementationPlan> => {
  try {
    // Build context
    const filesContext = buildFilesContext(files)
    const structureSummary = buildStructureSummary(structure)

    const prompt = `You are a senior software engineer. Generate an implementation plan for the following issue.

ISSUE:
Title: ${issueTitle}
Body: ${issueBody}

REPOSITORY CONTEXT:
Frameworks: ${structure.frameworkHints.join(', ') || 'Unknown'}
${structureSummary}

RELEVANT FILES:
${filesContext}

TASK:
Generate a structured implementation plan. Return a JSON object with:
- complexity: "Low" | "Medium" | "High"
- estimatedScope: { filesAffected: number, effort: string (e.g., "2-4 hours"), riskLevel: string (e.g., "Low/Medium/High") }
- understanding: short explanation of the issue and affected systems
- relevantAreas: array of relevant systems/files/modules
- phases: array of { title, purpose, tasks: [], risks: [] } (max ${limits.maxPhases} phases)
- testingChecklist: array of test items
- aiPrompts: array of SHORT practical coding prompts (1-2 sentences each)

Guidelines:
- Be specific and actionable
- Focus on practical implementation steps
- Include edge cases and risks
- Keep AI prompts concise and practical
- For small issues, use compact plans
- For large issues, split into phases
- Avoid generic filler or fake certainty

Return ONLY valid JSON, no markdown formatting.`

    const [response] = await bot.chat(prompt, {})
    const plan = parseImplementationPlan(response, files)

    // Ensure AI prompts are short
    plan.aiPrompts = plan.aiPrompts.map(p => 
      p.length > 200 ? p.substring(0, 200) + '...' : p
    )

    return plan
  } catch (error: any) {
    console.error('Error generating implementation plan:', error.message)
    return getFallbackPlan(issueTitle, issueBody)
  }
}

/**
 * Build context from retrieved files
 */
const buildFilesContext = (files: FileContent[]): string => {
  const contexts: string[] = []

  for (const file of files) {
    const preview = file.content.length > 500 
      ? file.content.substring(0, 500) + '\n... (truncated)'
      : file.content
    
    contexts.push(`### ${file.path}\n\`\`\`\n${preview}\n\`\`\``)
  }

  return contexts.join('\n\n')
}

/**
 * Parse implementation plan from LLM response
 */
const parseImplementationPlan = (response: string, files: FileContent[]): ImplementationPlan => {
  try {
    const jsonMatch = response.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      throw new Error('No JSON found in response')
    }

    const parsed = JSON.parse(jsonMatch[0])
    
    // Validate and fill defaults
    return {
      complexity: parsed.complexity || 'Medium',
      estimatedScope: parsed.estimatedScope || {
        filesAffected: files.length,
        effort: 'Unknown',
        riskLevel: 'Medium'
      },
      understanding: parsed.understanding || 'Analysis pending',
      relevantAreas: parsed.relevantAreas || [],
      phases: parsed.phases || [],
      testingChecklist: parsed.testingChecklist || [],
      aiPrompts: parsed.aiPrompts || []
    }
  } catch (error) {
    console.error('Error parsing implementation plan:', error)
    throw error
  }
}

/**
 * Fallback plan when LLM fails
 */
const getFallbackPlan = (issueTitle: string, issueBody: string): ImplementationPlan => {
  return {
    complexity: 'Medium',
    estimatedScope: {
      filesAffected: 0,
      effort: 'Unknown',
      riskLevel: 'Medium'
    },
    understanding: `Issue: ${issueTitle}. Manual analysis required.`,
    relevantAreas: [],
    phases: [{
      title: 'Implementation',
      purpose: 'Implement the requested changes',
      tasks: [
        'Review the issue requirements',
        'Implement the solution',
        'Test the changes'
      ],
      risks: [
        'Unknown complexity',
        'Potential edge cases'
      ]
    }],
    testingChecklist: [
      'Manual testing required',
      'Verify issue is resolved'
    ],
    aiPrompts: [
      'Review the issue and implement the solution following best practices.'
    ]
  }
}

// =============================================================================
// PLAN FORMATTING
// =============================================================================

/**
 * Format implementation plan as GitHub comment (CodeRabbit-style)
 */
export const formatPlanAsComment = (plan: ImplementationPlan): string => {
  const lines: string[] = []

  lines.push('# 🧠 Implementation Plan')
  lines.push('')

  // Complexity Badge
  const complexityEmoji = plan.complexity === 'Low' ? '🟢' : plan.complexity === 'Medium' ? '🟡' : '🔴'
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
  lines.push('*Generated by Prix AI - Autonomous Code Planning*')

  return lines.join('\n')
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
  const startTime = Date.now()
  const limits = TIER_LIMITS[options.tier]

  const metrics: PlanningMetrics = {
    filesRetrieved: 0,
    tokenEstimate: 0,
    retrievalRounds: 0,
    executionDuration: 0,
    tier: options.tier
  }

  try {
    // Stage 1: Repository Mapping
    const structure = await mapRepositoryStructure(
      options.owner,
      options.repo,
      options.ref
    )

    // Stage 2: Relevant File Prediction
    const predictions = await predictRelevantFiles(
      options.issueTitle,
      options.issueBody,
      structure,
      bot,
      limits
    )

    // Stage 3: Selective File Retrieval
    let files = await retrieveFiles(
      predictions,
      options.owner,
      options.repo,
      options.ref,
      limits
    )

    metrics.filesRetrieved = files.length
    metrics.retrievalRounds = 1

    // Stage 4: Context Expansion (if enabled)
    if (limits.enableContextExpansion && files.length > 0) {
      files = await expandContext(
        files,
        options.owner,
        options.repo,
        options.ref,
        limits,
        structure
      )
      metrics.retrievalRounds++
      metrics.filesRetrieved = files.length
    }

    // Estimate tokens (rough estimate: 4 chars per token)
    const totalChars = files.reduce((sum, f) => sum + f.size, 0)
    metrics.tokenEstimate = Math.ceil(totalChars / 4)

    // Stage 5: Implementation Plan Generation
    const plan = await generateImplementationPlan(
      options.issueTitle,
      options.issueBody,
      files,
      structure,
      bot,
      limits
    )

    metrics.executionDuration = Date.now() - startTime

    return { plan, metrics }
  } catch (error: any) {
    metrics.executionDuration = Date.now() - startTime
    console.error('Error generating plan:', error.message)
    throw error
  }
}
