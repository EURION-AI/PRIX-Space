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

/**
 * Legacy shim for setting octokit. No-op since we use ALS now.
 */
export function setOctokit(newOctokit: any) {}
