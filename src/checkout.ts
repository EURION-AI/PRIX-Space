import {prixSpawn} from './utils'
import { existsSync, rmSync, mkdirSync } from 'fs'
import { join } from 'path'

export interface CheckoutOptions {
  cloneUrl: string
  workDir: string
  headSha: string
}

/**
 * Clones repository into a temporary directory for analysis.
 * Required because some auditing logic uses 'git grep' or 'git commit'.
 */
export const checkoutRepo = async (options: CheckoutOptions): Promise<string> => {
  const {cloneUrl, workDir, headSha} = options

  if (existsSync(workDir)) {
    rmSync(workDir, {recursive: true, force: true})
  }
  mkdirSync(workDir, {recursive: true})

  // SECURITY: Never log cloneUrl as it contains the installation token
  console.log(`Cloning repository (shallow)...`)

  // SAFETY: Use prixSpawn with argument array to prevent shell injection
  // SECURITY: use --quiet to prevent token leakage in output
  // PERFORMANCE: --depth=1 for shallow clone (much faster)
  const cloneResult = prixSpawn(
    'git',
    ['clone', '--quiet', '--depth=1', '--no-checkout', cloneUrl, '.'],
    {cwd: workDir}
  )
  if (cloneResult.status !== 0) {
    throw new Error(`Git clone failed: ${cloneResult.stderr}`)
  }

  // Fetch the specific commit we need
  const fetchResult = prixSpawn(
    'git',
    ['fetch', '--depth=1', 'origin', headSha],
    {cwd: workDir}
  )
  if (fetchResult.status !== 0) {
    throw new Error(`Git fetch failed: ${fetchResult.stderr}`)
  }

  const checkoutResult = prixSpawn('git', ['checkout', headSha], {cwd: workDir})
  if (checkoutResult.status !== 0) {
    throw new Error(`Git checkout failed: ${checkoutResult.stderr}`)
  }

  // Configure git user for Remedy PRs
  prixSpawn('git', ['config', 'user.name', 'PRIX AI Auditor'], {cwd: workDir})
  prixSpawn('git', ['config', 'user.email', 'bot@prix.ai'], {cwd: workDir})

  return workDir
}
