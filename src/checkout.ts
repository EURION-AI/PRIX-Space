/**
 * Git Repository Checkout Helper (local `git clone`).
 * Distinct from billing checkout (`src/billing/checkout.ts`) and API file checkout (`src/api-checkout.ts`).
 */
import {prixSpawn} from './utils'
import {mkdirSync, existsSync, rmSync, writeFileSync} from 'fs'
import {getCurrentContext} from './context'
import * as path from 'path'
import {tmpdir} from 'os'
import {BRANDING} from './url-config'

/**
 * Retry a function with exponential backoff
 */
const retryWithBackoff = async <T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  baseDelay: number = 1000
): Promise<T> => {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt === maxRetries) {
        throw error
      }

      const delay = baseDelay * Math.pow(2, attempt - 1)
      console.log(
        `Git operation failed (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms...`
      )
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
  throw new Error('Max retries exceeded')
}

/**
 * Clones the repository into a temporary directory for analysis.
 * Required because some auditing logic uses 'git grep' or 'git commit'.
 */
export const checkoutRepo = async (tempDir: string): Promise<string> => {
  const ctx = getCurrentContext()
  if (!ctx) throw new Error('No context available for checkout')

  const {owner, repo} = ctx.repo
  const installationId = ctx.probotContext.payload.installation?.id
  if (!installationId) {
    throw new Error(
      'Installation ID missing from payload. Ensure the app is correctly installed on the repository.'
    )
  }

  // We need an installation token for cloning
  // Probot context provides this through 'context.octokit' if needed,
  // but it's easier to use the authenticated URL if possible.
  // Standard App cloning URL: https://x-access-token:<token>@github.com/owner/repo.git

  const tokenResp =
    await ctx.probotContext.octokit.apps.createInstallationAccessToken({
      installation_id: installationId
    })
  const token = tokenResp.data.token

  const headBranch = ctx.probotContext.payload.pull_request.head.ref
  const headSha = ctx.probotContext.payload.pull_request.head.sha

  if (existsSync(tempDir)) {
    rmSync(tempDir, {recursive: true, force: true})
  }
  mkdirSync(tempDir, {recursive: true})

  // SECURITY: Use GIT_ASKPASS instead of embedding token in clone URL
  // Write askpass outside tempDir so git clone '.' sees an empty target
  const askpassPath = path.join(tmpdir(), '.git-askpass-' + Date.now())
  const isWin = process.platform === 'win32'
  writeFileSync(
    askpassPath,
    isWin
      ? `@echo off\r\necho ${token}\r\n`
      : `#!/bin/sh\necho "${token}"\n`,
    isWin ? {} : {mode: 0o700}
  )

  const cloneUrl = `https://github.com/${owner}/${repo}.git`
  const askpassEnv = {GIT_ASKPASS: askpassPath}

  console.log(`Cloning ${owner}/${repo} (shallow)...`)

  // SAFETY: Use prixSpawn with argument array to prevent shell injection
  // PERFORMANCE: --depth=1 for shallow clone (much faster)
  const cloneResult = await retryWithBackoff(
    async () => {
      // Clean and recreate temp dir before each attempt to avoid partial-checkout conflicts
      if (existsSync(tempDir)) {
        rmSync(tempDir, {recursive: true, force: true})
      }
      mkdirSync(tempDir, {recursive: true})
      writeFileSync(
        askpassPath,
        isWin
          ? `@echo off\r\necho ${token}\r\n`
          : `#!/bin/sh\necho "${token}"\n`,
        isWin ? {} : {mode: 0o700}
      )

      const result = prixSpawn(
        'git',
        ['clone', '--quiet', '--depth=1', '--no-checkout', cloneUrl, '.'],
        {cwd: tempDir, env: askpassEnv}
      )
      if (result.status !== 0) {
        throw new Error(`Git clone failed: ${result.stderr}`)
      }
      return result
    },
    3,
    2000
  ) // 3 retries, 2s base delay

  // Fetch specific commit we need
  const fetchResult = await retryWithBackoff(
    async () => {
      const result = prixSpawn(
        'git',
        ['fetch', '--depth=1', 'origin', headSha],
        {cwd: tempDir, env: askpassEnv}
      )
      if (result.status !== 0) {
        throw new Error(`Git fetch failed: ${result.stderr}`)
      }
      return result
    },
    2,
    1000
  ) // 2 retries, 1s base delay

  const checkoutResult = prixSpawn('git', ['checkout', headSha], {cwd: tempDir})
  if (checkoutResult.status !== 0) {
    throw new Error(`Git checkout failed: ${checkoutResult.stderr}`)
  }

  // Clean up askpass script
  try { rmSync(askpassPath, {force: true}) } catch {}

  // Configure git user for Remedy PRs
  prixSpawn('git', ['config', 'user.name', BRANDING.BOT_NAME], {cwd: tempDir})
  prixSpawn('git', ['config', 'user.email', BRANDING.BOT_EMAIL], {cwd: tempDir})

  return tempDir
}
