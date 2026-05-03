// Node 20 includes native fetch support

// AI Client for Groq with Failover Support
// Fallback shims for Probot runtime
const info = console.log
const warning = console.warn
const error = console.error
const setFailed = (msg: string) => {
  // Throw instead of process.exit to avoid killing the Probot server
  throw new Error(msg)
}

import {
  ChatGPTAPI as AIClient,
  ChatGPTError as AIError,
  ChatMessage,
  SendMessageOptions
} from 'chatgpt'
import pRetry from 'p-retry'
import {AIOptions, Options} from './options'
import {TokenLimits} from './limits'
import {getTokenCount} from './tokenizer'

import {sleep} from './utils'

export interface Ids {
  parentMessageId?: string
  conversationId?: string
}

class TokenThrottler {
  private static usage: {timestamp: number; tokens: number}[] = []
  private static readonly WINDOW_MS = 60000
  private static readonly LIMIT = 11000 // 11k safe limit for 12k TPM

  static async throttle(estimatedTokens: number): Promise<void> {
    // Use while loop instead of recursion to avoid stack overflow on long waits
    while (true) {
      const now = Date.now()
      this.usage = this.usage.filter(u => now - u.timestamp < this.WINDOW_MS)
      
      const currentTokens = this.usage.reduce((sum, u) => sum + u.tokens, 0)
      
      if (currentTokens + estimatedTokens > this.LIMIT) {
        // If a single request is already over the limit, we can't wait for it to clear
        if (estimatedTokens > this.LIMIT) {
          throw new Error(`Single request estimated tokens (${estimatedTokens}) exceeds TPM limit (${this.LIMIT}). Please reduce review scope.`)
        }
        // Bug #1 Fix: guard against empty array before accessing [0]
        const oldestTimestamp = this.usage.length > 0 ? this.usage[0].timestamp : now
        const waitTime = this.WINDOW_MS - (now - oldestTimestamp) + 1000
        info(`TPM Limit approaching (${currentTokens}/${this.LIMIT} tokens used). Throttling for ${Math.round(waitTime / 1000)}s...`)
        await sleep(Math.max(waitTime, 1000))
        continue
      }
      
      this.usage.push({timestamp: Date.now(), tokens: estimatedTokens})
      break
    }
  }
}

export class Bot {
  private api: AIClient | null = null
  private readonly options: Options
  private readonly aiOptions: AIOptions
  private currentModel: string
  private fallbackModels: string[]

  constructor(options: Options, aiOptions: AIOptions) {
    this.options = options
    this.aiOptions = aiOptions
    this.currentModel = aiOptions.model
    
    // Setup fallback chain based on tier
    if (Options.HEAVY_MODELS.includes(this.currentModel)) {
      this.fallbackModels = [...Options.HEAVY_MODELS]
    } else {
      this.fallbackModels = [...Options.LIGHT_MODELS]
    }
    
    // Remove current model from fallbacks to avoid immediate repeat
    this.fallbackModels = this.fallbackModels.filter(m => m !== this.currentModel)

    this.initClient()
  }

  private initClient(): void {
    const apiKey = process.env.GROQ_API_KEY || process.env.AI_API_KEY
    if (apiKey) {
      const currentDate = new Date().toISOString().split('T')[0]
      const limits = new TokenLimits(this.currentModel)
      const systemMessage = `${this.options.systemMessage} 
Knowledge cutoff: ${limits.knowledgeCutOff}
Current date: ${currentDate}
IMPORTANT: Entire response must be in ISO code: ${this.options.language}
`

      this.api = new AIClient({
        apiBaseUrl: this.options.apiBaseUrl,
        systemMessage,
        apiKey,
        apiOrg: process.env.AI_API_ORG || undefined,
        debug: this.options.debug,
        maxModelTokens: limits.maxTokens,
        maxResponseTokens: Math.min(600, limits.responseTokens), // OPTIMIZATION: Cap at 600 tokens
        completionParams: {
          temperature: this.options.modelTemperature,
          model: this.currentModel
        }
      })
      info(`Initialized AI client with model: ${this.currentModel}`)
    } else {
      throw new Error("Missing 'GROQ_API_KEY' or 'AI_API_KEY'")
    }
  }

  chat = async (message: string, ids: Ids): Promise<[string, Ids]> => {
    let res: [string, Ids] = ['', {}]
    try {
      res = await this.chat_(message, ids)
      return res
    } catch (e: unknown) {
      if (e instanceof AIError) {
        warning(`AI communication error: ${e.message}`)
      }
      return res
    }
  }

  private readonly chat_ = async (
    message: string,
    ids: Ids
  ): Promise<[string, Ids]> => {
    const start = Date.now()
    if (!message) return ['', {}]

    let response: ChatMessage | undefined

    if (this.api != null) {
      const opts: SendMessageOptions = {
        timeoutMs: this.options.timeoutMS
      }
      if (ids.parentMessageId) {
        opts.parentMessageId = ids.parentMessageId
      }

      try {
        // Bug #2 Fix: use known limits instead of accessing private library field
        const limits = new TokenLimits(this.currentModel)
        const estimatedTokens = getTokenCount(message) + limits.responseTokens
        await TokenThrottler.throttle(estimatedTokens)

        response = await pRetry(
          async () => {
            try {
              return await this.api!.sendMessage(message, opts)
            } catch (e: any) {
              // 429 Rate Limit or 413 Payload Too Large Detected
              if ((e?.status === 429 || e?.status === 413) && this.fallbackModels.length > 0) {
                const nextModel = this.fallbackModels.shift()
                if (nextModel) {
                  const errorType = e?.status === 429 ? 'Rate limit' : 'Payload size'
                  warning(`${errorType} hit for ${this.currentModel}. Switching to fallback: ${nextModel}`)
                  this.currentModel = nextModel
                  this.initClient() // Re-initialize with new model
                  // A5 Fix: clear conversation chain — new client has no message history
                  delete opts.parentMessageId
                  throw e 
                }
              }
              throw e
            }
          },
          {
            retries: this.options.retries,
            onFailedAttempt: (error) => {
                info(`Attempt ${error.attemptNumber} failed. ${error.retriesLeft} retries left.`)
            }
          }
        )
      } catch (e: unknown) {
        if (e instanceof AIError) {
          info(`AI Error: ${e.message} (Last model used: ${this.currentModel})`)
        }
      }
      
      const end = Date.now()
      info(`AI response time: ${end - start} ms`)
    } else {
      setFailed('AI client is not initialized')
    }
    
    let responseText = ''
    if (response != null) {
      responseText = response.text
    }
    
    const newIds: Ids = {
      parentMessageId: response?.id,
      conversationId: response?.conversationId
    }
    return [responseText, newIds]
  }
}
