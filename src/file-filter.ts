/**
 * Smart File Classification System for PRIX AI
 *
 * This module provides intelligent file filtering to prevent token waste
 * on generated, dependency, build, and irrelevant files.
 */

export interface FileClassification {
  filename: string
  category:
    | 'source'
    | 'generated'
    | 'dependency'
    | 'lockfile'
    | 'node_modules'
    | 'unknown'
  skipLLM: boolean
  reason?: string
}

export interface TokenSavingsMetrics {
  skippedFiles: number
  skippedTokensEstimate: number
  categories: Record<string, number>
}

// =============================================================================
// PART 1: FILE CLASSIFICATION PATTERNS
// =============================================================================

export const IGNORED_PATTERNS = [
  /node_modules\//,
  /dist\//,
  /build\//,
  /\.next\//,
  /coverage\//,
  /\.min\.js$/,
  /\.bundle\.js$/,
  /\.generated\./,
  /vendor\//,
  /\.map$/,
  /\.snap$/,
  /\.lock$/,
  /\.md$/, // Skip markdown files unless explicitly requested
  /__pycache__\//,
  /\.pyc$/,
  /\.egg-info\//,
  /target\//, // Rust/Java build output
  /out\//, // TypeScript/JavaScript build output
  /\.cache\//,
  /\.vscode\//,
  /\.idea\//,
  /\.DS_Store$/,
  /Thumbs\.db$/
]

export const LOCKFILES = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'Cargo.lock',
  'poetry.lock',
  'requirements.txt',
  'Pipfile.lock',
  'go.sum',
  'composer.lock'
]

// Token estimation constants (rough estimates)
const TOKENS_PER_LINE = 4
const TOKENS_PER_KB = 150

// =============================================================================
// PART 2: FILE CLASSIFICATION FUNCTION
// =============================================================================

/**
 * Classify a file based on its path and determine if it should skip LLM processing
 */
export const classifyFile = (filename: string): FileClassification => {
  const lowerFilename = filename.toLowerCase()

  // Check for node_modules first (highest priority)
  if (lowerFilename.includes('node_modules/')) {
    return {
      filename,
      category: 'node_modules',
      skipLLM: true,
      reason: 'node_modules directory should not be committed to Git'
    }
  }

  // Check for lockfiles
  const isLockfile = LOCKFILES.some(lockfile => {
    const lockfileLower = lockfile.toLowerCase()
    return (
      lowerFilename.endsWith(lockfileLower) ||
      lowerFilename.includes(lockfileLower)
    )
  })

  if (isLockfile) {
    return {
      filename,
      category: 'lockfile',
      skipLLM: true,
      reason: 'Dependency lockfile - skipping deep AI analysis'
    }
  }

  // Check for other ignored patterns
  for (const pattern of IGNORED_PATTERNS) {
    if (pattern.test(filename)) {
      return {
        filename,
        category: 'generated',
        skipLLM: true,
        reason: 'Generated or build artifact'
      }
    }
  }

  // Default to source code
  return {
    filename,
    category: 'source',
    skipLLM: false
  }
}

/**
 * Classify multiple files and return metrics
 */
export const classifyFiles = (
  filenames: string[]
): {
  classifications: FileClassification[]
  metrics: TokenSavingsMetrics
} => {
  const classifications: FileClassification[] = []
  const metrics: TokenSavingsMetrics = {
    skippedFiles: 0,
    skippedTokensEstimate: 0,
    categories: {}
  }

  for (const filename of filenames) {
    const classification = classifyFile(filename)
    classifications.push(classification)

    if (classification.skipLLM) {
      metrics.skippedFiles++

      // Track by category
      metrics.categories[classification.category] =
        (metrics.categories[classification.category] || 0) + 1

      // Estimate tokens saved (rough estimate based on file path length)
      // In a real implementation, this would use actual file size
      const estimatedTokens = Math.max(1000, filename.length * TOKENS_PER_LINE)
      metrics.skippedTokensEstimate += estimatedTokens
    }
  }

  return {classifications, metrics}
}

// =============================================================================
// PART 3: LIGHTWEIGHT RECOMMENDATION GENERATION
// =============================================================================

/**
 * Generate a lightweight recommendation for a skipped file
 */
export const generateRecommendation = (
  classification: FileClassification
): string | null => {
  if (!classification.skipLLM) {
    return null
  }

  switch (classification.category) {
    case 'node_modules':
      return `## 💡 Recommendation

\`node_modules/\` was detected in this pull request.

This directory should usually not be committed to Git.

### Suggested Fix

Add this to \`.gitignore\`:

\`\`\`gitignore
node_modules/
\`\`\`

### AI Agent Prompt

Remove committed node_modules files and update .gitignore to exclude them permanently.`

    case 'lockfile':
      return `## ℹ️ Optimization Suggestion

Large dependency lockfile changes detected.

Consider separating dependency updates into dedicated PRs to reduce review noise and improve review clarity.`

    case 'generated':
      return `## 💡 Recommendation

Generated/build artifacts were detected and skipped from AI review to improve review performance and reduce unnecessary noise.`

    default:
      return `## ℹ️ Information

File \`${classification.filename}\` was skipped from AI review: ${classification.reason || 'No specific reason provided'}`
  }
}

/**
 * Generate consolidated recommendations for multiple skipped files
 */
export const generateConsolidatedRecommendations = (
  classifications: FileClassification[]
): string[] => {
  const recommendations: string[] = []
  const seenCategories = new Set<string>()

  // Group by category to avoid duplicate recommendations
  const byCategory = new Map<string, FileClassification[]>()
  for (const classification of classifications) {
    if (classification.skipLLM) {
      if (!byCategory.has(classification.category)) {
        byCategory.set(classification.category, [])
      }
      byCategory.get(classification.category)!.push(classification)
    }
  }

  // Generate one recommendation per category
  for (const [category, files] of byCategory.entries()) {
    if (seenCategories.has(category)) continue
    seenCategories.add(category)

    const representative = files[0]
    const recommendation = generateRecommendation(representative)

    if (recommendation) {
      // Add file count if multiple files in this category
      let finalRecommendation = recommendation
      if (files.length > 1) {
        finalRecommendation = recommendation.replace(
          /was detected/,
          `(${files.length} files) were detected`
        )
      }
      recommendations.push(finalRecommendation)
    }
  }

  return recommendations
}

// =============================================================================
// PART 4: METRICS LOGGING
// =============================================================================

/**
 * Log token savings metrics
 */
export const logTokenSavings = (metrics: TokenSavingsMetrics): void => {
  console.log('REVIEW_OPTIMIZATION', {
    skippedFiles: metrics.skippedFiles,
    skippedTokensEstimate: metrics.skippedTokensEstimate,
    reason: 'File classification filtering',
    categories: metrics.categories
  })

  // Human-readable summary
  if (metrics.skippedFiles > 0) {
    const tokenK = (metrics.skippedTokensEstimate / 1000).toFixed(0)
    console.log(`Skipped ${metrics.skippedFiles} generated/irrelevant files`)
    console.log(`Estimated token savings: ${tokenK}k`)
  }
}

// =============================================================================
// PART 5: UTILITY FUNCTIONS
// =============================================================================

/**
 * Filter files to only include those that should be processed by LLM
 */
export const filterFilesForLLM = (filenames: string[]): string[] => {
  return filenames.filter(filename => !classifyFile(filename).skipLLM)
}

/**
 * Check if a specific file should skip LLM processing
 */
export const shouldSkipLLM = (filename: string): boolean => {
  return classifyFile(filename).skipLLM
}

/**
 * Get the category of a file
 */
export const getFileCategory = (filename: string): string => {
  return classifyFile(filename).category
}
