/**
 * API-based Patch Applicator for AI Autofix
 *
 * Applies patches using GitHub Contents API instead of local filesystem.
 * No git clone required - direct file modification via API.
 */

import {ApiCheckout} from '../api-checkout'
import {Project, DiagnosticCategory} from 'ts-morph'

export interface PatchRequest {
  filename: string
  functionName?: string
  functionStartLine?: number
  functionEndLine?: number
  lineStart?: number
  lineEnd?: number
  newCode: string
  language: string
}

export interface PatchResult {
  success: boolean
  error?: string
  originalContent?: string
  modifiedContent?: string
  commitSha?: string
  appliedStartLine?: number
  appliedEndLine?: number
  // Aliases for compatibility with existing code
  originalCode?: string
  patchedCode?: string
}

/**
 * Apply a patch using GitHub Contents API
 */
export const applyPatchAPI = async (
  apiCheckout: ApiCheckout,
  request: PatchRequest
): Promise<PatchResult> => {
  try {
    console.log(`[PATCH] Applying to ${request.filename}`)

    // Get current file content
    const currentFile = await apiCheckout.getFile(request.filename)
    const originalLines = currentFile.content.split('\n')

    // Apply the patch
    let modifiedContent: string

    if (request.functionStartLine && request.functionEndLine) {
      // Function-level replacement
      const startIdx = Math.max(0, request.functionStartLine - 1)
      const endIdx = Math.min(originalLines.length, request.functionEndLine)

      const before = originalLines.slice(0, startIdx)
      const after = originalLines.slice(endIdx)

      modifiedContent = [
        ...before,
        ...request.newCode.split('\n'),
        ...after
      ].join('\n')
    } else if (request.lineStart && request.lineEnd) {
      // Line-level replacement
      const startIdx = Math.max(0, request.lineStart - 1)
      const endIdx = Math.min(originalLines.length, request.lineEnd)

      const before = originalLines.slice(0, startIdx)
      const after = originalLines.slice(endIdx)

      modifiedContent = [
        ...before,
        ...request.newCode.split('\n'),
        ...after
      ].join('\n')
    } else {
      throw new Error(
        'Invalid patch request: must specify either function or line range'
      )
    }

    // Verify the patch doesn't introduce syntax errors
    const project = new Project({ useInMemoryFileSystem: true })
    const ext = request.filename.endsWith('.tsx') ? '.tsx' : '.ts'
    const sourceFile = project.createSourceFile(`temp${ext}`, modifiedContent)
    
    const diagnostics = sourceFile.getPreEmitDiagnostics()
    const hasSyntaxErrors = diagnostics.some(
      d => d.getCategory() === DiagnosticCategory.Error
    )

    if (hasSyntaxErrors) {
      throw new Error('Generated patch introduces syntax errors and was aborted for safety.')
    }

    // Commit the change via API
    const commitMessage = `Fix: ${request.functionName || 'code issue'} in ${request.filename}`
    const commitSha = await apiCheckout.updateFile(
      request.filename,
      modifiedContent,
      commitMessage
    )

    console.log(`[PATCH] ✓ Successfully applied patch to ${request.filename}`)

    return {
      success: true,
      originalContent: currentFile.content,
      modifiedContent,
      commitSha,
      appliedStartLine: request.functionStartLine || request.lineStart,
      appliedEndLine: request.functionEndLine || request.lineEnd,
      // Set aliases for compatibility
      originalCode: currentFile.content,
      patchedCode: modifiedContent
    }
  } catch (error) {
    return {
      success: false,
      error: `Patch application failed: ${error}`
    }
  }
}

/**
 * Rollback a patch using GitHub Contents API
 */
export async function rollbackPatchAPI(
  apiCheckout: ApiCheckout,
  filename: string,
  originalContent: string,
  commitSha: string
): Promise<PatchResult> {
  try {
    console.log(`[ROLLBACK] Rolling back ${filename}`)

    // Restore original content
    const commitMessage = `Rollback: Restore ${filename} to previous state`
    const newCommitSha = await apiCheckout.updateFile(
      filename,
      originalContent,
      commitMessage
    )

    console.log(`[ROLLBACK] ✓ Successfully rolled back ${filename}`)

    return {
      success: true,
      commitSha: newCommitSha
    }
  } catch (error) {
    return {
      success: false,
      error: `Rollback failed: ${error}`
    }
  }
}
