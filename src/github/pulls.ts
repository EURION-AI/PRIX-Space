/**
 * PULL REQUEST OPERATIONS
 *
 * Fetches PR data, diffs, and changed files.
 */

import { Buffer } from 'buffer';
import {octokit} from '../octokit'
import {repo, context} from '../context'

export interface PRFile {
  filename: string
  status: 'added' | 'modified' | 'removed' | 'renamed'
  additions: number
  deletions: number
  changes: number
  patch?: string
}

export async function getPRFiles(context: {owner: string, repo: string, pullNumber: number, octokit: any}): Promise<PRFile[]> {
  const files = await context.octokit.pulls.listFiles({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullNumber
  })

  return files.data.map((file: any) => ({
    filename: file.filename,
    status: file.status as any,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    patch: file.patch
  }))
}

export async function getDiff(base: string, head: string): Promise<string> {
  const diff = await octokit.repos.compareCommits({
    owner: repo.owner,
    repo: repo.repo,
    base,
    head
  })

  return diff.data.files?.map(f => f.patch).join('\n') || ''
}

export async function getFileContent(filename: string, ref: string): Promise<string> {
  try {
    const content = await octokit.repos.getContent({
      owner: repo.owner,
      repo: repo.repo,
      path: filename,
      ref
    })

    if ('content' in content.data) {
      return Buffer.from(content.data.content, 'base64').toString('utf-8')
    }
  } catch (error) {
    // File might not exist or be inaccessible
    return ''
  }

  return ''
}
