/**
 * Issue Planning System for Prix AI
 *
 * A multi-stage selective retrieval pipeline for generating implementation plans.
 * Optimized for low token usage, fast execution, and actionable engineering plans.
 */

import {octokit} from './octokit'
import {Bot} from './bot'
import {
  isGeneratedFile,
  logIgnoredFile,
  logTokenSavings,
  resetFilterMetrics,
  isDiffTooLarge
} from './generated-filter'

import {
  type FileContent,
  type FileSummary,
  type ImplementationPlan,
  type PlanOptions,
  type PlanningMetrics,
  type PlanTierLimits,
  type RelevantFilePrediction,
  type RepositoryStructure,
  TIER_LIMITS,
  TOKEN_BUDGET
} from './planner/types'
import {smartTruncate} from './planner/token-budget'
import {generateFileSummary} from './planner/file-summary'
import {
  detectIssueMode,
  heuristicFileSelection,
  shouldIgnorePath,
  validateFileExistsInTree
} from './planner/selection'
import {
  generateAgenticPlanningPrompt,
  generateCompactFallback,
  parseFallbackPlan,
  parsePlanResponse
} from './planner/formatting'

// Re-export modularized planner API so all existing callers continue working unchanged
export {
  type PlanTier,
  type PlanTierLimits,
  type RepositoryStructure,
  type RelevantFilePrediction,
  type FileContent,
  type ImplementationPlan,
  type PlanPhase,
  type PlanningMetrics,
  type FileSummary,
  type IssueMode,
  type PlanOptions,
  TIER_LIMITS,
  TOKEN_BUDGET
} from './planner/types'
export {smartTruncate, extractRelevantSnippet} from './planner/token-budget'
export {generateFileSummary} from './planner/file-summary'
export {
  detectIssueMode,
  ISSUE_MODE_PROMPTS,
  heuristicFileSelection,
  validateFileExistsInTree,
  SENSITIVE_FILE_PATTERNS,
  IGNORED_PATTERNS
} from './planner/selection'
export {
  generateCompactFallback,
  generateAgenticPlanningPrompt,
  formatPlanAsComment
} from './planner/formatting'

// =============================================================================
// STAGE 1: LIGHTWEIGHT REPOSITORY MAPPING
// =============================================================================

interface CacheEntry {
  structure: RepositoryStructure
  timestamp: number
}

const repoStructureCache = new Map<string, CacheEntry>()

const getCacheKey = (owner: string, repo: string, ref: string): string =>
  `${owner}/${repo}/${ref}`

const isCacheValid = (entry: CacheEntry): boolean =>
  Date.now() - entry.timestamp < TOKEN_BUDGET.CACHE_TTL_MS

export const mapRepositoryStructure = async (
  owner: string,
  repo: string,
  ref: string = 'HEAD'
): Promise<RepositoryStructure> => {
  const cacheKey = getCacheKey(owner, repo, ref)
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
      if (shouldIgnorePath(item.path)) continue

      if (item.type === 'blob') {
        structure.files.push(item.path)
        if (!item.path.includes('/')) {
          structure.rootFiles.push(item.path)
        }
        const ext = item.path.split('.').pop()
        if (ext && ext !== item.path) {
          extensions.add(`.${ext}`)
        }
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
          } catch {}
        }
      } else if (item.type === 'tree') {
        folders.add(item.path)
      }
    }

    structure.extensions = Array.from(extensions)
    structure.folders = Array.from(folders).slice(0, 100)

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

export const clearRepoCache = (owner?: string, repo?: string): void => {
  if (owner && repo) {
    for (const key of repoStructureCache.keys()) {
      if (key.startsWith(`${owner}/${repo}/`)) {
        repoStructureCache.delete(key)
        console.log('[REPO CACHE] Cleared cache for', key)
      }
    }
  } else {
    repoStructureCache.clear()
    console.log('[REPO CACHE] Cleared all cache')
  }
}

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

// =============================================================================
// STAGE 2: RELEVANT FILE PREDICTION
// =============================================================================

export const predictRelevantFiles = async (
  issueTitle: string,
  issueBody: string,
  structure: RepositoryStructure,
  bot: Bot,
  limits: PlanTierLimits
): Promise<RelevantFilePrediction[]> => {
  try {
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

    console.log('TOKEN_USAGE', {
      action: 'ISSUE_PLANNING',
      model: bot.getCurrentModel(),
      planningStage: 'file_prediction',
      promptLength: prompt.length,
      responseLength: response.length,
      timestamp: new Date().toISOString()
    })

    return parseLLMPredictions(response).slice(0, limits.maxFiles)
  } catch (error: any) {
    console.error('Error predicting relevant files:', error.message)
    return []
  }
}

const buildStructureSummary = (structure: RepositoryStructure): string => {
  const lines: string[] = [
    `Total files: ${structure.files.length}`,
    `Extensions: ${structure.extensions.slice(0, 10).join(', ')}`,
    `Main folders: ${structure.folders.slice(0, 15).join(', ')}`
  ]
  if (structure.rootFiles.length > 0) {
    lines.push(`Root files: ${structure.rootFiles.join(', ')}`)
  }
  return lines.join('\n')
}

const parseLLMPredictions = (response: string): RelevantFilePrediction[] => {
  try {
    const jsonMatch = response.match(/\[[\s\S]*\]/)
    if (!jsonMatch) return []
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

export const retrieveFiles = async (
  predictions: RelevantFilePrediction[],
  owner: string,
  repo: string,
  ref: string,
  limits: PlanTierLimits
): Promise<FileContent[]> => {
  const retrievedFiles: FileContent[] = []
  let totalChars = 0

  const sorted = predictions.sort((a, b) => {
    const confidenceOrder = {high: 0, medium: 1, low: 2}
    return confidenceOrder[a.confidence] - confidenceOrder[b.confidence]
  })

  for (const prediction of sorted) {
    if (isGeneratedFile(prediction.path)) {
      logIgnoredFile(prediction.path, 0)
      continue
    }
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
      if (isDiffTooLarge(content)) {
        console.log(
          `Diff too large for ${prediction.path}, skipping (${size} chars)`
        )
        logIgnoredFile(prediction.path, size)
        continue
      }

      if (totalChars + size > limits.maxChars) {
        const remainingChars = limits.maxChars - totalChars
        if (remainingChars > 1000) {
          const safeContent = smartTruncate(content, remainingChars)
          retrievedFiles.push({
            path: prediction.path,
            content: safeContent,
            size: safeContent.length
          })
          totalChars = limits.maxChars
        }
        break
      }

      retrievedFiles.push({path: prediction.path, content, size})
      totalChars += size
    } catch (error: any) {
      console.error(`Error retrieving file ${prediction.path}:`, error.message)
    }
  }

  logTokenSavings()
  return retrievedFiles
}

// =============================================================================
// STAGE 4: CONTEXT EXPANSION
// =============================================================================

export const expandContext = async (
  files: FileContent[],
  owner: string,
  repo: string,
  ref: string,
  limits: PlanTierLimits,
  structure: RepositoryStructure
): Promise<FileContent[]> => {
  if (!limits.enableContextExpansion) return files

  const expandedFiles = [...files]
  const importedPaths = new Set<string>()
  let totalExpandedChars = 0

  for (const file of files) {
    for (const imp of extractImports(file.content)) {
      importedPaths.add(imp)
    }
  }

  for (const importPath of Array.from(importedPaths).slice(0, 2)) {
    if (expandedFiles.length >= limits.maxFiles) break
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
        if (totalExpandedChars + fileSize > TOKEN_BUDGET.MAX_EXPANDED_TOKENS) {
          console.log(
            '[CONTEXT EXPANSION] File would exceed token budget, skipping:',
            resolvedPath
          )
          continue
        }
        expandedFiles.push({path: resolvedPath, content, size: fileSize})
        totalExpandedChars += fileSize
      }
    } catch {}
  }

  console.log('[CONTEXT EXPANSION] Summary', {
    originalFiles: files.length,
    expandedFiles: expandedFiles.length,
    totalExpandedChars,
    maxExpandedTokens: TOKEN_BUDGET.MAX_EXPANDED_TOKENS
  })

  return expandedFiles
}

const extractImports = (content: string): string[] => {
  const imports: string[] = []
  for (const line of content.split('\n')) {
    const importMatch = line.match(/import.*from ['"]([^'"]+)['"]/)
    if (importMatch) imports.push(importMatch[1])
    const pythonMatch = line.match(/^(?:from|import)\s+(\S+)/)
    if (pythonMatch) imports.push(pythonMatch[1])
    const rubyMatch = line.match(/require\s+['"]([^'"]+)['"]/)
    if (rubyMatch) imports.push(rubyMatch[1])
  }
  return imports
}

const resolveImportPath = (
  importPath: string,
  structure: RepositoryStructure
): string | null => {
  if (importPath.startsWith('./') || importPath.startsWith('../')) {
    return importPath
  }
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

// =============================================================================
// MAIN ORCHESTRATION
// =============================================================================

export const generatePlan = async (
  options: PlanOptions,
  bot: Bot
): Promise<{plan: ImplementationPlan; metrics: PlanningMetrics}> => {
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
    const issueMode = detectIssueMode(options.issueTitle, options.issueBody)
    console.log('[ISSUE MODE]', {mode: issueMode, title: options.issueTitle})

    structure = await mapRepositoryStructure(
      options.owner,
      options.repo,
      options.ref
    )

    let filteredPredictions: RelevantFilePrediction[]
    const isSimpleIssue =
      options.issueTitle.length < 120 &&
      structure.files.length < 50 &&
      !options.issueBody.toLowerCase().includes('architecture') &&
      !options.issueBody.toLowerCase().includes('complex')

    if (isSimpleIssue) {
      console.log(
        '[HEURISTIC RETRIEVAL] Using heuristic file selection for simple issue'
      )
      filteredPredictions = heuristicFileSelection(
        options.issueTitle,
        options.issueBody,
        structure.files,
        issueMode
      ).map(path => ({
        path,
        confidence: 'medium' as const,
        reasoning: 'Heuristic selection based on issue keywords'
      }))
    } else {
      console.log('[LLM RETRIEVAL] Using AI file selection for complex issue')
      filteredPredictions = (
        await predictRelevantFiles(
          options.issueTitle,
          options.issueBody,
          structure,
          bot,
          limits
        )
      ).slice(0, TOKEN_BUDGET.MAX_RETRIEVED_FILES)
    }

    const predictionsToRetrieve = filteredPredictions
      .filter(
        prediction =>
          structure &&
          validateFileExistsInTree(prediction.path, structure.files)
      )
      .slice(0, TOKEN_BUDGET.MAX_RETRIEVED_FILES)

    console.log(
      '[PARALLEL RETRIEVAL] Fetching',
      predictionsToRetrieve.length,
      'files in parallel'
    )

    const results = await Promise.allSettled(
      predictionsToRetrieve.map(prediction =>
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
    )

    const files: FileContent[] = []
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) {
        const file = result.value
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

    const fileSummaries: FileSummary[] = []
    for (const file of files) {
      fileSummaries.push(await generateFileSummary(file.content, file.path))
    }

    const planningPrompt = generateAgenticPlanningPrompt(
      options.issueTitle,
      options.issueBody,
      fileSummaries,
      issueMode
    )

    metrics.tokenEstimate = Math.ceil(planningPrompt.length / 3.5)

    let plan: ImplementationPlan
    try {
      plan = await generateImplementationPlanWithPrompt(planningPrompt, bot)
    } catch (planErr: any) {
      console.error('[PLAN_GENERATION_RETRY]', {
        error: planErr.message,
        stack: planErr.stack,
        attempt: retryCount + 1
      })
      if (retryCount < maxRetries) {
        retryCount++
        console.warn('[RETRY] Retrying plan generation', {attempt: retryCount})
      } else {
        console.error('[PLAN GENERATION FAILED] Using compact fallback')
      }
      const fallbackContent = generateCompactFallback(
        options.issueTitle,
        fileSummaries.map(f => f.path),
        issueMode
      )
      plan = parseFallbackPlan(fallbackContent)
    }

    metrics.executionDuration = Date.now() - startTime
    return {plan, metrics}
  } catch (error: any) {
    metrics.executionDuration = Date.now() - startTime
    console.error('[PLAN GENERATION ERROR]', {
      error: error.message,
      stack: error.stack
    })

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
    return {plan: parseFallbackPlan(fallbackContent), metrics}
  }
}

const generateImplementationPlanWithPrompt = async (
  prompt: string,
  bot: Bot
): Promise<ImplementationPlan> => {
  const [response] = await bot.chat(prompt, {
    max_tokens: TOKEN_BUDGET.MAX_OUTPUT_TOKENS
  } as any)

  console.log('TOKEN_USAGE', {
    action: 'ISSUE_PLANNING',
    model: bot.getCurrentModel(),
    planningStage: 'plan_generation',
    promptLength: prompt.length,
    responseLength: response.length,
    timestamp: new Date().toISOString()
  })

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

  const plan = parsePlanResponse(response)
  console.log('PARSED_PLAN', {
    phases: plan.phases.length,
    understanding: plan.understanding.substring(0, 200)
  })
  return plan
}

const retrieveSingleFile = async (
  path: string,
  owner: string,
  repo: string,
  ref: string
): Promise<FileContent> => {
  const {data} = await octokit.repos.getContent({owner, repo, path, ref})
  const content = Buffer.from((data as any).content, 'base64').toString('utf-8')
  return {path, content, size: content.length}
}
