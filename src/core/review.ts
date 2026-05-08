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

    try {
      const fileContent = await getFileContent(file.filename, 'HEAD')
      const inputs = new Inputs(
        file.filename,
        fileContent,
        file.patch,
        '', // static analysis - can be added later
        ''
      )

      const prompt = prompts.renderReviewFileDiff(inputs)
      
      // Use parseOrRetry for robust parsing
      const response = await parseOrRetry(async () => {
        return await provider.review(prompt)
      })

      if (response && response.issues) {
        // Add filename to each issue
        const issuesWithFile = response.issues.map(issue => ({
          ...issue,
          file: file.filename
        }))
        allIssues.push(...issuesWithFile)
      }
    } catch (error) {
      warning(`Failed to review file ${file.filename}: ${error}`)
    }
  }

  return allIssues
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
    
    const provider = new GroqProvider(aiOptions, systemMessage)

    const prompts = new Prompts()

    // Get PR files
    const files = await getPRFiles({
      owner: context.owner,
      repo: context.repo,
      pullNumber: context.pullNumber,
      octokit: context.octokit
    })
    
    // Filter out generated files
    const filteredFiles = files.filter(f => !isGeneratedFile(f.filename))
    
    if (filteredFiles.length === 0) {
      info('No files to review')
      return
    }

    // Create batches based on file count
    const batches = createBatches(filteredFiles)
    info(`Processing ${filteredFiles.length} files in ${batches.length} batch(es)`)

    // Checkout repo for context
    const tempDir = process.env.TEMP_DIR || '/tmp/prix'
    
    // Create installation token
    const tokenResp = await context.octokit.apps.createInstallationAccessToken({
      installation_id: context.installationId
    })
    const token = tokenResp.data.token
    const cloneUrl = `https://x-access-token:${token}@github.com/${context.owner}/${context.repo}.git`
    
    const repoPath = await checkoutRepo({
      cloneUrl,
      workDir: tempDir,
      headSha: context.headSha
    })

    // Review each batch
    const allIssues: ReviewIssue[] = []
    for (const batch of batches) {
      const issues = await reviewFiles(provider, batch.files, repoPath, prompts)
      allIssues.push(...issues)
    }

    // Sort issues by severity (critical first)
    const severityOrder = { critical: 0, major: 1, minor: 2, info: 3 }
    allIssues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity])

    // Post comments
    if (allIssues.length > 0) {
      // Post individual review comments
      for (const issue of allIssues) {
        try {
          await createReviewComment(
            issue,
            issue.file,
            issue.startLine,
            issue.endLine
          )
        } catch (error) {
          warning(`Failed to post comment for ${issue.file}:${issue.startLine}: ${error}`)
        }
      }

      // Post summary
      await createSummaryComment(allIssues)
    } else {
      // Post LGTM comment
      await createSummaryComment([])
    }

    const duration = (Date.now() - startTime) / 1000
    info(`Review completed in ${duration}s. Found ${allIssues.length} issue(s)`)
  } catch (error) {
    warning(`Review failed: ${error}`)
    throw error
  }
}
