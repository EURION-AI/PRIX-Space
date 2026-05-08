/**
 * SIMPLE REVIEW ORCHESTRATION
 *
 * GitHub PR → extract diff → send to LLM → validate JSON → render UI
 * With intelligent batching for efficiency.
 */

import {LLMProvider} from '../providers/base'
import {GroqProvider} from '../providers/groq'
import {ReviewIssue, parseOrRetry} from './schema'
import {renderReviewComment, renderSummary} from './renderer'
import {Inputs} from './inputs'
import {Prompts} from '../prompts'
import {getPRFiles, getFileContent} from '../github/pulls'
import {createReviewComment, createSummaryComment} from '../github/comments'
import {isGeneratedFile} from '../generated-filter'
import {checkoutRepo} from '../checkout'
import {AIOptions} from '../options'
import {ReviewContext, PRFile} from './types'

const info = console.log
const warning = console.warn

/**
 * Batch strategy for efficient LLM usage
 */
interface FileBatch {
  files: PRFile[]
  totalLines: number
}

function createBatches(files: PRFile[], maxFilesPerBatch: number = 5): FileBatch[] {
  const batches: FileBatch[] = []
  let currentBatch: FileBatch = { files: [], totalLines: 0 }

  for (const file of files) {
    const lines = file.changes || 0
    
    if (currentBatch.files.length >= maxFilesPerBatch || currentBatch.totalLines + lines > 500) {
      batches.push(currentBatch)
      currentBatch = { files: [], totalLines: 0 }
    }

    currentBatch.files.push(file)
    currentBatch.totalLines += lines
  }

  if (currentBatch.files.length > 0) {
    batches.push(currentBatch)
  }

  return batches
}

/**
 * Review a single file or batch of files
 */
async function reviewFiles(
  provider: LLMProvider,
  files: PRFile[],
  repoPath: string,
  prompts: Prompts
): Promise<ReviewIssue[]> {
  const allIssues: ReviewIssue[] = []

  for (const file of files) {
    // Skip generated files
    if (isGeneratedFile(file.filename)) {
      continue
    }

    // Skip deleted files
    if (file.status === 'removed') {
      continue
    }

    // Skip files without patches
    if (!file.patch) {
      continue
    }

    const issues = await reviewFile(provider, file, prompts)
    allIssues.push(...issues)
  }

  return allIssues
}

/**
 * Review a single file
 */
async function reviewFile(provider: LLMProvider, file: PRFile, prompts: Prompts): Promise<ReviewIssue[]> {
  try {
    // Work with diff and file content directly - no cloning needed
    const inputs = new Inputs(
      file.filename,
      file.fileContent, // Use provided file content directly
      file.patch,     // Use provided patch
      '',           // No static analysis needed for basic review
      ''
    )

    const prompt = prompts.renderReviewFileDiff(inputs)
      
      // Use parseOrRetry for robust parsing
      const response = await parseOrRetry(async () => {
        return await provider.review(prompt)
      })
      
      if (response && response.issues) {
        // Enhance each issue with missing required fields
        const enhancedIssues = response.issues.map((issue: any) => {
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
            }
          }
          
          return {
            file: file.filename,
            startLine,
            endLine,
            severity: issue.severity || 'info',
            type: issue.type || 'best-practice',
            title: issue.description || 'Code Issue',
            summary: issue.description || 'Potential issue detected in code',
            technicalDetails: issue.description || 'No technical details available',
            impact: 'Unknown impact',
            riskLevel: issue.severity === 'critical' ? 'High' : issue.severity === 'major' ? 'Medium' : 'Low',
            fixRecommendation: 'Review and fix the identified issue',
            fixPrompt: `Please fix the following issue: ${issue.description}`,
            confidence: 0.7,
            certainty: 'likely' as const
          }
        })
        return enhancedIssues
      }
      
      return []
    } catch (error) {
      warning(`Failed to review file ${file.filename}: ${error}`)
      return []
    }
  }

/**
 * Main review orchestration
 */
export async function runReview(context: ReviewContext): Promise<void> {
  const startTime = Date.now()

  try {
    // Initialize provider
    const aiOptions = new AIOptions(
      process.env.MODEL || 'llama-3.3-70b-versatile',
      null,
      0.3
    )
    
    const systemMessage = process.env.SYSTEM_MESSAGE || 'You are an expert code reviewer.'
    
    // Create PR files from context
    const prFiles = await context.octokit.pulls.listFiles({
      owner: context.owner,
      repo: context.repo,
      pull_number: context.pullNumber
    })

    // Filter and batch files
    const filteredFiles = prFiles.data
      .filter((file: any) => file.status !== 'removed')
      .map((file: any) => ({
        filename: file.filename,
        patch: file.patch,
        sha: file.sha,
        fileContent: file.fileContent || '', // Use provided file content
      }))
    
    if (filteredFiles.length === 0) {
      info('No files to review')
      return
    }

    // Create batches based on file count
    const batches = createBatches(filteredFiles)
    info(`Processing ${filteredFiles.length} files in ${batches.length} batch(es)`)

    // Review each batch
    const allIssues: ReviewIssue[] = []
    for (const batch of batches) {
      const issues = await reviewFiles(new GroqProvider(aiOptions, systemMessage), batch.files, '', new Prompts())
      allIssues.push(...issues)
    }

    // Sort issues by severity (critical first)
    const severityOrder = { critical: 0, major: 1, minor: 2, info: 3 }
    allIssues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity])

    // Post comments
    if (allIssues.length > 0) {
      const commentContext = {
        owner: context.owner,
        repo: context.repo,
        pullNumber: context.pullNumber,
        octokit: context.octokit
      }

      // Post summary
      await createSummaryComment(commentContext, allIssues)
    } else {
      const commentContext = {
        owner: context.owner,
        repo: context.repo,
        pullNumber: context.pullNumber,
        octokit: context.octokit
      }
      // Post LGTM comment
      await createSummaryComment(commentContext, [])
    }

    const duration = (Date.now() - startTime) / 1000
    info(`Review completed in ${duration}s. Found ${allIssues.length} issue(s)`)
  } catch (error) {
    warning(`Review failed: ${error}`)
    throw error
  }
}
