import {createAppAuth} from '@octokit/auth-app'
import {Octokit} from '@octokit/rest'
import {db} from './supabase'

/**
 * Handles the POST /api/github/mount request.
 *
 * Flow:
 * 1. Validate request body (installationId, githubId required)
 * 2. Generate an Installation Access Token using the App's credentials
 * 3. List all repositories accessible to the installation
 * 4. Overwrite selected_repos and github_installation_id in Supabase
 * 5. Return the repo list and token metadata to the frontend
 */

export interface MountRequest {
  installationId: number
  githubId: number
}

export interface MountResponse {
  success: boolean
  repos: string[]
  tokenExpiresAt?: string
  error?: string
}

/**
 * Generates a GitHub App JWT Octokit instance for app-level endpoints
 * (e.g. GET /app/installations, GET /users/{username}/installation).
 */
export async function createAppOctokit(): Promise<InstanceType<typeof Octokit>> {
  const appId = process.env.APP_ID
  let privateKey = process.env.PRIVATE_KEY

  if (!appId || !privateKey) {
    throw new Error(
      'APP_ID and PRIVATE_KEY must be set in environment variables.'
    )
  }

  privateKey = privateKey.replace(/\\n/g, '\n').replace(/^"(.*)"$/, '$1')

  const auth = createAppAuth({
    appId: Number(appId),
    privateKey
  })

  const appAuth = await auth({type: 'app'})
  return new Octokit({auth: appAuth.token})
}

/**
 * Generates a GitHub App Installation Access Token and returns an
 * authenticated Octokit instance scoped to that installation.
 */
export async function createInstallationOctokit(installationId: number): Promise<{
  octokit: InstanceType<typeof Octokit>
  token: string
  expiresAt: string
}> {
  const appId = process.env.APP_ID
  let privateKey = process.env.PRIVATE_KEY

  if (!appId || !privateKey) {
    throw new Error(
      'APP_ID and PRIVATE_KEY must be set in environment variables.'
    )
  }

  // Sanitize private key (same as index.ts)
  privateKey = privateKey.replace(/\\n/g, '\n').replace(/^"(.*)"$/, '$1')

  const auth = createAppAuth({
    appId: Number(appId),
    privateKey
  })

  // Request an installation access token
  const installationAuth = await auth({
    type: 'installation',
    installationId
  })

  const octokit = new Octokit({
    auth: installationAuth.token
  })

  return {
    octokit,
    token: installationAuth.token,
    expiresAt:
      (installationAuth as any).expiresAt ||
      new Date(Date.now() + 3600000).toISOString()
  }
}

/**
 * Lists all repositories accessible to the given installation.
 * Handles pagination automatically.
 */
async function listInstallationRepos(
  octokit: InstanceType<typeof Octokit>
): Promise<string[]> {
  const repos: string[] = []
  let page = 1
  const perPage = 100

  while (true) {
    const response = await octokit.request('GET /installation/repositories', {
      per_page: perPage,
      page
    })

    const fetchedRepos = response.data.repositories || []
    for (const repo of fetchedRepos) {
      repos.push(repo.full_name)
    }

    // If we got fewer than perPage, we've reached the last page
    if (fetchedRepos.length < perPage) {
      break
    }
    page++
  }

  return repos
}

/**
 * Updates the user record in Supabase with the installation ID and
 * overwrites selected_repos with the repos from the installation.
 */
async function syncUserInstallation(
  githubId: number,
  installationId: number,
  repos: string[]
): Promise<void> {
  // UPSERT: Update if exists, otherwise this is an error
  // (user should already exist from the OAuth signup flow)
  const result = await db.query(
    `UPDATE users
     SET github_installation_id = $1,
         selected_repos = $2,
         updated_at = NOW()
     WHERE github_id = $3`,
    [installationId, repos, githubId]
  )

  if (result.rowCount === 0) {
    throw new Error(
      `No user found with github_id=${githubId}. User must sign up before mounting repositories.`
    )
  }
}

/**
 * Main mount handler — called by the Express route.
 */
export async function handleMount(body: MountRequest): Promise<MountResponse> {
  const {installationId, githubId} = body

  // 1. Validate
  if (!installationId || !githubId) {
    return {
      success: false,
      repos: [],
      error: 'Missing required fields: installationId and githubId'
    }
  }

  if (typeof installationId !== 'number' || typeof githubId !== 'number') {
    return {
      success: false,
      repos: [],
      error: 'installationId and githubId must be numbers'
    }
  }

  try {
    // 2. Generate Installation Access Token
    console.log(
      `[MOUNT] Generating installation token for installation=${installationId}, user=${githubId}`
    )
    const {octokit, expiresAt} = await createInstallationOctokit(installationId)

    // 3. List accessible repos
    const repos = await listInstallationRepos(octokit)
    console.log(
      `[MOUNT] Found ${repos.length} repos for installation ${installationId}: ${repos.join(', ')}`
    )

    // 4. Sync to database (overwrite strategy)
    await syncUserInstallation(githubId, installationId, repos)
    console.log(
      `[MOUNT] Successfully synced ${repos.length} repos for user ${githubId}`
    )

    return {
      success: true,
      repos,
      tokenExpiresAt: expiresAt
    }
  } catch (err: any) {
    console.error(`[MOUNT] Error: ${err.message}`)
    return {
      success: false,
      repos: [],
      error: err.message || 'Internal server error'
    }
  }
}
