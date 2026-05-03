import {prixExec} from './utils'
import {mkdirSync, existsSync, rmSync} from 'fs'
import {join} from 'path'
import {getCurrentContext} from './context'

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
    throw new Error('Installation ID missing from payload. Ensure the app is correctly installed on the repository.')
  }
  
  // We need an installation token for cloning
  // Probot context provides this through 'context.octokit' if needed,
  // but it's easier to use the authenticated URL if possible.
  // Standard App cloning URL: https://x-access-token:<token>@github.com/owner/repo.git
  
  const tokenResp = await ctx.probotContext.octokit.apps.createInstallationAccessToken({
    installation_id: installationId
  })
  const token = tokenResp.data.token
  
  const cloneUrl = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`
  const headBranch = ctx.probotContext.payload.pull_request.head.ref
  const headSha = ctx.probotContext.payload.pull_request.head.sha
  
  if (existsSync(tempDir)) {
    rmSync(tempDir, {recursive: true, force: true})
  }
  mkdirSync(tempDir, {recursive: true})

  // SECURITY: Never log cloneUrl as it contains the installation token
  console.log(`Cloning ${owner}/${repo}...`)
  
  // SECURITY: use --quiet to prevent token leakage in output, stdio: 'pipe' to capture errors privately
  prixExec(`git clone --quiet --no-checkout ${cloneUrl} .`, {cwd: tempDir, stdio: 'pipe'})
  prixExec(`git fetch origin ${headSha}`, {cwd: tempDir})
  prixExec(`git checkout ${headSha}`, {cwd: tempDir})
  
  // Configure git user for Remedy PRs
  prixExec(`git config user.name "PRIX AI Auditor"`, {cwd: tempDir})
  prixExec(`git config user.email "bot@prix.ai"`, {cwd: tempDir})

  return tempDir
}
