import * as fs from 'fs'
import dotenv from 'dotenv'
import {Probot, Server} from 'probot'
import prixApp from '../index'
import {createSafeLoggingOptions} from './http-logging'

dotenv.config()

function loadPrivateKey(): string | undefined {
  const inline = process.env.PRIVATE_KEY
  if (inline && inline.trim().length > 0) {
    if (inline.includes('-----BEGIN')) {
      return inline.replace(/\\n/g, '\n')
    }
    try {
      const decoded = Buffer.from(inline.trim(), 'base64').toString('utf8')
      if (decoded.includes('-----BEGIN')) return decoded
    } catch {
      // fall through to raw value
    }
    return inline.replace(/\\n/g, '\n')
  }

  const keyPath = process.env.PRIVATE_KEY_PATH
  if (keyPath && fs.existsSync(keyPath)) {
    return fs.readFileSync(keyPath, 'utf8')
  }
  return undefined
}

async function main() {
  if (!process.env.LOG_LEVEL) {
    process.env.LOG_LEVEL = 'warn'
  }

  const privateKey = loadPrivateKey()
  const appId = Number(process.env.APP_ID)
  const port = Number(process.env.PORT) || 3000
  const host = process.env.HOST
  const baseUrl = process.env.GHE_HOST
    ? `${process.env.GHE_PROTOCOL || 'https'}://${process.env.GHE_HOST}/api/v3`
    : 'https://api.github.com'

  if (!appId || !privateKey) {
    throw new Error(
      'APP_ID and PRIVATE_KEY (or PRIVATE_KEY_PATH) are required to start the PRIX server.'
    )
  }

  const server = new Server({
    host,
    port,
    webhookPath: process.env.WEBHOOK_PATH,
    webhookProxy: process.env.WEBHOOK_PROXY_URL,
    loggingOptions: createSafeLoggingOptions(),
    Probot: Probot.defaults({
      appId,
      privateKey,
      secret: process.env.WEBHOOK_SECRET,
      redisConfig: process.env.REDIS_URL,
      baseUrl
    })
  })
  server.log.level = process.env.LOG_LEVEL || 'warn'

  await server.load(prixApp)
  await server.start()
}

void main().catch(err => {
  console.error('Failed to start PRIX server:', err?.message || err)
  process.exit(1)
})
