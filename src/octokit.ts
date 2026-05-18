import {Octokit} from '@octokit/rest'
import {als} from './context'

/**
 * Access the Octokit instance for the current request context.
 * Thread-safe for Probot.
 */
export const octokit = new Proxy({} as Octokit, {
  get(target, prop) {
    const context = als.getStore()
    if (!context) {
      throw new Error('Octokit accessed outside of an isolated context.')
    }
    return (context.octokit as any)[prop]
  }
})

// No-op kept for backward compatibility - ALS proxy is the only pattern used
export function setOctokit(_newOctokit: any) {}
