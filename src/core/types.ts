/**
 * SHARED TYPE CONTRACTS
 *
 * Explicit typed interfaces for v2 architecture.
 * No more passing around Probot context objects.
 */

export interface ReviewContext {
  owner: string
  repo: string
  pullNumber: number
  installationId: number,
  headSha: string,
  baseSha?: string
  octokit: any
}

export interface PRFile {
  filename: string
  status: 'added' | 'modified' | 'removed' | 'renamed'
  additions: number
  deletions: number
  changes: number
  patch?: string
  fileContent?: string  // Add file content for direct review access
}
