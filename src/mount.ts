import {createAppAuth} from '@octokit/auth-app'
import {Octokit} from '@octokit/rest'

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
  return new Octokit({auth: appAuth.token, request:{timeout:10000}})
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
    auth: installationAuth.token, request:{timeout:10000}
  })

  return {
    octokit,
    token: installationAuth.token,
    expiresAt:
      (installationAuth as any).expiresAt ||
      new Date(Date.now() + 3600000).toISOString()
  }
}
