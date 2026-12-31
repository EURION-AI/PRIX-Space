import {dispatch} from './dispatch'
/**
 * PRIX OpenRouter AI Client
 *
 * Native OpenRouter client built on the official `openai` SDK,
 * tuned specifically for OpenRouter:
 * - Native server-side `models` fallback array (single round-trip failover)
 * - Sticky prompt caching prefix (static system prompt first)
 * - Strict `json_schema` structured outputs with graceful fallback for new models
 * - Real token & USD cost telemetry from OpenRouter's `usage` payload
 * - Fixed mutex-safe TokenThrottler (no double-release)
 * - Immediate abort on 413 payload-too-large errors
 */

import OpenAI from 'openai'
import pRetry, {AbortError} from 'p-retry'
import {z} from 'zod'
import {Mutex} from 'async-mutex'
import {AIOptions, Options} from './options'
import {TokenLimits} from './limits'
import {getTokenCount} from './tokenizer'
import {sleep} from './utils'

const info = console.log
const warning = console.warn
const error = console.error
const debug: (...args: any[]) => void =
  process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => {}

export interface Ids {
  parentMessageId?: string
  conversationId?: string
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens: number
  costUsd: number
  model: string
}

export interface AgentToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface AgentToolResult {
  toolName: string
  args: Record<string, unknown>
  output: string
  error?: boolean
}

export interface ChatWithToolsOptions {
  systemPrompt: string
  userPrompt: string
  tools: AgentToolDefinition[]
  executeTool: (name: string, args: Record<string, unknown>) => Promise<string>
  maxTurns?: number
  maxToolCalls?: number
  maxTokens?: number
  modelOverride?: string
}

export interface ChatWithToolsResult {
  text: string
  toolCalls: AgentToolResult[]
  turnsUsed: number
  hitBudget: boolean
}

export class AllModelsFailedError extends Error {
  constructor(message = 'All AI models failed after exhausting fallback chain') {
    super(message)
    this.name = 'AllModelsFailedError'
  }
}

class TokenThrottler {
  private static usage: {timestamp: number; tokens: number}[] = []
  private static readonly WINDOW_MS = 60000
  private static readonly mutex = new Mutex()

  private static get LIMIT(): number {
    return parseInt(process.env.OPENROUTER_TPM_LIMIT || '1000000', 10)
  }

  static async throttle(estimatedTokens: number): Promise<void> {
    while (true) {
      let waitMs = 0

      // Only hold the mutex for reading/mutating the sliding window array.
      // NEVER call this.mutex.release() manually inside runExclusive().
      await this.mutex.runExclusive(async () => {
        const now = Date.now()
        this.usage = this.usage.filter(u => now - u.timestamp < this.WINDOW_MS)
        const currentTokens = this.usage.reduce((sum, u) => sum + u.tokens, 0)

        if (currentTokens + estimatedTokens > this.LIMIT) {
          const oldestTimestamp =
            this.usage.length > 0 ? this.usage[0].timestamp : now
          waitMs = Math.max(this.WINDOW_MS - (now - oldestTimestamp) + 500, 500)
          info(
            `TPM limit approaching (${currentTokens}/${this.LIMIT}). Waiting ${Math.round(waitMs / 1000)}s...`
          )
        } else {
          this.usage.push({timestamp: now, tokens: estimatedTokens})
        }
      })

      if (waitMs === 0) return
      await sleep(waitMs)
    }
  }
}

export function stripReasoningTags(text: string): string {
  if (!text) return ''
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .trim()
}

export function extractResponseText(response: any): string {
  const message = response?.choices?.[0]?.message
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') {
    return stripReasoningTags(content)
  }
  // Some OpenRouter providers return content as an array of parts
  if (Array.isArray(content)) {
    const joined = content
      .map((part: any) => {
        if (typeof part === 'string') return part
        if (part && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
    return stripReasoningTags(joined)
  }
  return ''
}

export function buildFallbackChain(
  primaryModel: string,
  explicitFallbacks?: string[]
): string[] {
  const candidates =
    explicitFallbacks && explicitFallbacks.length > 0
      ? explicitFallbacks
      : Options.getEnvFallbackModels()

  const seen = new Set<string>([primaryModel])
  const unique: string[] = []
  for (const model of candidates) {
    const trimmed = model.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      unique.push(trimmed)
    }
  }
  return unique
}

export class Bot {
  private client: OpenAI
  private readonly options: Options
  private readonly aiOptions: AIOptions
  private currentModel: string
  private readonly fallbackModels: string[]
  private readonly conversationHistory = new Map<
    string,
    Array<{role: 'user' | 'assistant'; content: string}>
  >()
  private lastUsage: TokenUsage | null = null
  private totalUsage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    model: ''
  }

  constructor(
    options: Options,
    aiOptions: AIOptions,
    fallbackModels?: string[]
  ) {
    this.options = options
    this.aiOptions = aiOptions
    this.currentModel = aiOptions.model
    this.fallbackModels = buildFallbackChain(this.currentModel, fallbackModels)
    this.totalUsage.model = this.currentModel

    const apiKey = process.env.OPENROUTER_API_KEY || process.env.AI_API_KEY
    if (!apiKey) {
      throw new Error("Missing 'OPENROUTER_API_KEY' or 'AI_API_KEY'")
    }

    const defaultHeaders: Record<string, string> = {
      'HTTP-Referer': process.env.OPENROUTER_SITE_URL || 'https://www.prixai.xyz',
      'X-Title': process.env.OPENROUTER_APP_TITLE || 'PRIX AI Auditor'
    }

    this.client = new OpenAI({
      apiKey, maxRetries:0,
      baseURL: this.options.apiBaseUrl || 'https://openrouter.ai/api/v1',
      timeout: this.options.timeoutMS,
      defaultHeaders
    })

    info(
      `Initialized PRIX OpenRouter client: model=${this.currentModel}` +
        (this.fallbackModels.length > 0
          ? ` fallbacks=[${this.fallbackModels.join(', ')}]`
          : '')
    )
  }

  getCurrentModel(): string {
    return this.currentModel
  }

  getLastUsage(): TokenUsage | null {
    return this.lastUsage
  }

  getCumulativeUsage(): TokenUsage {
    return {...this.totalUsage}
  }

  private buildStaticSystemMessage(override?: string): string {
    // Keep static content FIRST with zero dynamic timestamps so OpenRouter
    // sticky prompt caching hits across files and PRs.
    const base = (override ?? this.options.systemMessage ?? '').trim()
    const languageLine = this.options.language
      ? `Respond in language: ${this.options.language}.`
      : ''
    return [base, languageLine].filter(Boolean).join('\n\n')
  }

  private buildProviderConfig(requireParameters: boolean): Record<string, any> | undefined {
    const sort = process.env.OPENROUTER_PROVIDER_SORT?.trim()
    const orderRaw = process.env.OPENROUTER_PROVIDER_ORDER?.trim()
    const cfg: Record<string, any> = {}
    if (orderRaw && this.currentModel.startsWith('deepseek/')) {
      const order = orderRaw
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean)
      if (order.length > 0) {
        cfg.order = order
        cfg.allow_fallbacks = true
      }
    } else if (sort && ['throughput', 'price', 'latency'].includes(sort)) {
      cfg.sort = sort
    }
    if (requireParameters) {
      cfg.require_parameters = true
    }
    return Object.keys(cfg).length > 0 ? cfg : undefined
  }

  private recordUsage(response: any, fallbackInputText: string, outputText: string): void {
    const usage = response?.usage
    const promptTokens =
      typeof usage?.prompt_tokens === 'number'
        ? usage.prompt_tokens
        : getTokenCount(fallbackInputText)
    const completionTokens =
      typeof usage?.completion_tokens === 'number'
        ? usage.completion_tokens
        : getTokenCount(outputText)
    const totalTokens =
      typeof usage?.total_tokens === 'number'
        ? usage.total_tokens
        : promptTokens + completionTokens
    const cachedTokens =
      typeof usage?.prompt_tokens_details?.cached_tokens === 'number'
        ? usage.prompt_tokens_details.cached_tokens
        : 0
    const costUsd = typeof usage?.cost === 'number' ? usage.cost : 0
    const model = response?.model || this.currentModel

    this.lastUsage = {
      promptTokens,
      completionTokens,
      totalTokens,
      cachedTokens,
      costUsd,
      model
    }
    this.totalUsage.promptTokens += promptTokens
    this.totalUsage.completionTokens += completionTokens
    this.totalUsage.totalTokens += totalTokens
    this.totalUsage.cachedTokens += cachedTokens
    this.totalUsage.costUsd += costUsd
    this.totalUsage.model = model

    info(
      `Token usage: ${promptTokens}+${completionTokens}=${totalTokens}` +
        (cachedTokens > 0 ? ` (cached: ${cachedTokens})` : '') +
        (costUsd > 0 ? ` ($${costUsd.toFixed(6)})` : '') +
        ` [${model}]`
    )
  }

  private async requestCompletion(
    messages: Array<{role: 'system' | 'user' | 'assistant'; content: string}>,
    opts?: {
      responseFormat?: Record<string, unknown>
      requireParameters?: boolean
      maxTokens?: number
      reasoning?: boolean | {enabled: boolean; max_tokens?: number}
    }
  ): Promise<{text: string; response: any}> {
    const limits = new TokenLimits(this.currentModel)
    let requestedMaxTokens = opts?.maxTokens ?? 4000
    // Reserve output headroom on top of any explicit reasoning budget so thinking
    // tokens cannot starve the JSON response (finish_reason=length with empty content).
    let reasoningConfig: Record<string, any> | undefined
    if (opts?.reasoning !== undefined) {
      if (opts.reasoning === false) {
        reasoningConfig = {enabled: false}
      } else if (opts.reasoning === true) {
        const cap = Number(process.env.OPENROUTER_REASONING_MAX_TOKENS || 0)
        if (cap > 0) {
          reasoningConfig = {enabled: true, max_tokens: cap}
          requestedMaxTokens = Math.max(requestedMaxTokens, cap + 2048)
        }
      } else {
        reasoningConfig = opts.reasoning
        if (
          opts.reasoning.enabled !== false &&
          typeof opts.reasoning.max_tokens === 'number' &&
          opts.reasoning.max_tokens > 0
        ) {
          requestedMaxTokens = Math.max(
            requestedMaxTokens,
            opts.reasoning.max_tokens + 2048
          )
        }
      }
    } else if (process.env.OPENROUTER_DISABLE_REASONING === 'true') {
      reasoningConfig = {enabled: false}
    }

    const maxTokens = Math.min(requestedMaxTokens, limits.responseTokens)
    const allModels = [this.currentModel, ...this.fallbackModels]
    const provider = this.buildProviderConfig(Boolean(opts?.requireParameters))

    const payload: Record<string, any> = {
      model: this.currentModel,
      temperature: this.options.modelTemperature,
      max_tokens: maxTokens,
      messages
    }

    if (allModels.length > 1) {
      // OpenRouter enforces a hard maximum of 3 entries in `models`.
      payload.models = allModels.slice(0, 3)
    }
    if (provider) {
      payload.provider = provider
    }
    if (opts?.responseFormat) {
      payload.response_format = opts.responseFormat
    }

    // Request usage metadata (including exact USD cost when available)
    payload.usage = {include: true}

    if (reasoningConfig) {
      payload.reasoning = reasoningConfig
    }

    const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0)
    const MAX_PAYLOAD_CHARS = 120000
    if (totalChars > MAX_PAYLOAD_CHARS) {
      throw new AbortError(
        `PAYLOAD_TOO_LARGE_PREVENTED: Message is ${totalChars} chars, limit is ${MAX_PAYLOAD_CHARS}`
      )
    }

    await TokenThrottler.throttle(getTokenCount(messages.map(m => m.content).join('\n')) + maxTokens)

    const response = await pRetry(
      async () => {
        try {
          return await dispatch(payload,p=>this.client.chat.completions.create(p as any))
        } catch (err: any) {
          const status = err?.status || err?.response?.status
          const msg = String(err?.message || '')

          // Never retry deterministic client/auth/payload errors
          if (status === 413 || msg.includes('Request Entity Too Large')) {
            throw new AbortError(`413 Payload Too Large (${totalChars} chars)`)
          }
          if (status === 401 || status === 403) {
            throw new AbortError(`OpenRouter authentication error (${status}): ${msg}`)
          }
          if (status === 400 || status === 404 || status === 422) {
            throw new AbortError(`OpenRouter non-retryable error (${status}): ${msg}`)
          }
          throw err
        }
      },
      {
        retries: Math.max(0, this.options.retries),
        onFailedAttempt: attemptErr => {
          info(
            `OpenRouter attempt ${attemptErr.attemptNumber} failed. ${attemptErr.retriesLeft} retries left.`
          )
        }
      }
    )

    const choice = response?.choices?.[0]
    const text = extractResponseText(response)
    if (!text) {
      const hasReasoning = Boolean(
        choice?.message?.reasoning || choice?.message?.reasoning_content
      )
      warning(
        `Empty content from provider [${response?.model || this.currentModel}] ` +
          `(finish_reason=${choice?.finish_reason ?? 'unknown'}, hasReasoning=${hasReasoning})`
      )
    }
    if (response?.model && response.model !== this.currentModel) {
      debug(`OpenRouter routed request to model: ${response.model}`)
    }
    return {text, response}
  }

  /**
   * Native structured output request using OpenRouter `json_schema` + Zod validation.
   * Automatically falls back to plain JSON prompt mode if a cheap/new model or
   * provider does not advertise strict `json_schema` support.
   */
  async chatStructured<T>(
    systemPrompt: string,
    userPrompt: string,
    schema: z.ZodType<T>,
    schemaName: string,
    jsonSchema: Record<string, unknown>,
    maxTokens: number = 4000
  ): Promise<T | null> {
    const start = Date.now()
    const strictEnabled = process.env.OPENROUTER_STRICT_SCHEMA !== 'false'
    const messages: Array<{role: 'system' | 'user'; content: string}> = []

    const sys = this.buildStaticSystemMessage(systemPrompt)
    if (sys) messages.push({role: 'system', content: sys})
    messages.push({role: 'user', content: userPrompt})

    const parseCandidate = (raw: string): T | null => {
      if (!raw) return null
      const cleaned = stripReasoningTags(raw)
      const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
      const jsonText = fenced ? fenced[1] : cleaned
      const firstBrace = jsonText.indexOf('{')
      const lastBrace = jsonText.lastIndexOf('}')
      if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
        return null
      }
      const parsed = JSON.parse(jsonText.slice(firstBrace, lastBrace + 1))
      const validated = schema.safeParse(parsed)
      return validated.success ? validated.data : null
    }

    // Attempt 1: Strict JSON schema on OpenRouter
    if (strictEnabled) {
      try {
        const {text, response} = await this.requestCompletion(messages, {
          responseFormat: {
            type: 'json_schema',
            json_schema: {
              name: schemaName,
              strict: true,
              schema: jsonSchema
            }
          },
          requireParameters: true,
          maxTokens
        })
        this.recordUsage(response, userPrompt, text)
        info(`AI structured response time: ${Date.now() - start} ms`)
        const parsed = parseCandidate(text)
        if (parsed !== null) return parsed
      } catch (err: any) {
        const msg = String(err?.message || err)
        if (/\b(?:timed?\s*out|timeout|aborted|abort)\b/i.test(msg)) {
          warning(
            `Strict json_schema timed out on ${this.currentModel}; skipping JSON fallback so caller fails open cleanly: ${msg}`
          )
          return null
        }
        warning(
          `Strict json_schema failed on ${this.currentModel}, falling back to JSON mode: ${msg}`
        )
      }
    }

    // Attempt 2: Plain JSON object mode (works on virtually every OpenRouter model)
    try {
      const {text, response} = await this.requestCompletion(messages, {
        responseFormat: {type: 'json_object'},
        requireParameters: false,
        maxTokens
      })
      this.recordUsage(response, userPrompt, text)
      info(`AI JSON fallback response time: ${Date.now() - start} ms`)
      return parseCandidate(text)
    } catch (err: any) {
      error(`Structured chat failed: ${err?.message || err}`)
      return null
    }
  }

  /**
   * Bounded OpenRouter tool-calling loop for Tier 2 agentic investigation.
   * Keeps the static system prompt first for OpenRouter sticky KV cache hits,
   * enforces strict maxTurns & maxToolCalls caps, and records usage per turn.
   */
  async chatWithTools(opts: ChatWithToolsOptions): Promise<ChatWithToolsResult> {
    const start = Date.now()
    const maxTurns = Math.max(1, Math.min(opts.maxTurns ?? 4, 8))
    const maxToolCalls = Math.max(1, Math.min(opts.maxToolCalls ?? 6, 16))
    const targetModel = opts.modelOverride?.trim() || this.currentModel
    const allModels = buildFallbackChain(targetModel, this.fallbackModels)
    const provider = this.buildProviderConfig(true)

    const messages: Array<Record<string, any>> = []
    const sys = this.buildStaticSystemMessage(opts.systemPrompt)
    if (sys) messages.push({role: 'system', content: sys})
    messages.push({role: 'user', content: opts.userPrompt})

    const recordedToolCalls: AgentToolResult[] = []
    let turnsUsed = 0
    let hitBudget = false

    for (let turn = 0; turn < maxTurns; turn++) {
      turnsUsed++
      const payload: Record<string, any> = {
        model: targetModel,
        temperature: this.options.modelTemperature,
        max_tokens: opts.maxTokens ?? 1200,
        messages,
        tools: opts.tools,
        tool_choice: 'auto',
        usage: {include: true}
      }
      if (allModels.length > 0) {
        // OpenRouter enforces a hard maximum of 3 entries in `models`.
        payload.models = Array.from(new Set([targetModel, ...allModels])).slice(0, 3)
      }
      if (provider) {
        payload.provider = provider
      }

      const estimatedTokens =
        getTokenCount(JSON.stringify(messages)) + (opts.maxTokens ?? 1200)
      await TokenThrottler.throttle(estimatedTokens)

      let response: any
      try {
        response = await dispatch(payload,p=>this.client.chat.completions.create(p as any))
      } catch (err: any) {
        warning(
          `chatWithTools turn ${turn + 1} failed on ${targetModel}: ${err?.message || err}`
        )
        return {
          text: '',
          toolCalls: recordedToolCalls,
          turnsUsed,
          hitBudget
        }
      }

      const choice = response?.choices?.[0]?.message
      const text = typeof choice?.content === 'string' ? choice.content : ''
      const toolCalls = Array.isArray(choice?.tool_calls) ? choice.tool_calls : []

      this.recordUsage(response, opts.userPrompt, text)

      if (toolCalls.length === 0) {
        info(
          `AI agent loop completed in ${turnsUsed} turn(s), ${recordedToolCalls.length} tool call(s), ${Date.now() - start} ms`
        )
        return {
          text,
          toolCalls: recordedToolCalls,
          turnsUsed,
          hitBudget
        }
      }

      // Append assistant message with tool_calls verbatim for next turn
      messages.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolCalls
      })

      for (const call of toolCalls) {
        if (recordedToolCalls.length >= maxToolCalls) {
          hitBudget = true
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: 'Tool call budget reached. Provide your final JSON verdict now.'
          })
          continue
        }

        const toolName = call?.function?.name || ''
        let parsedArgs: Record<string, unknown> = {}
        try {
          parsedArgs = call?.function?.arguments
            ? JSON.parse(call.function.arguments)
            : {}
        } catch {
          parsedArgs = {}
        }

        let output = ''
        let isError = false
        try {
          output = await opts.executeTool(toolName, parsedArgs)
        } catch (err: any) {
          isError = true
          output = `Tool error (${toolName}): ${err?.message || err}`
        }

        recordedToolCalls.push({
          toolName,
          args: parsedArgs,
          output,
          error: isError
        })

        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: output
        })
      }

      if (hitBudget) break
    }

    // Budget exhausted: request one final summary turn with no tools
    hitBudget = true
    try {
      messages.push({
        role: 'user',
        content:
          'Tool budget reached. Respond ONLY with your final JSON verdict based on the evidence gathered so far.'
      })
      const {text, response} = await this.requestCompletion(
        messages.filter(m => m.role === 'system' || m.role === 'user' || m.role === 'assistant').map(m => ({
          role: m.role as 'system' | 'user' | 'assistant',
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')
        })),
        {maxTokens: opts.maxTokens ?? 1800}
      )
      this.recordUsage(response, opts.userPrompt, text)
      return {
        text,
        toolCalls: recordedToolCalls,
        turnsUsed,
        hitBudget
      }
    } catch {
      return {
        text: '',
        toolCalls: recordedToolCalls,
        turnsUsed,
        hitBudget
      }
    }
  }

  chat = async (
    message: string,
    ids: Ids,
    opts?: {reasoning?: boolean | {enabled: boolean; max_tokens?: number}}
  ): Promise<[string, Ids]> => {
    try {
      return await this.chat_(message, ids, opts)
    } catch (e: unknown) {
      if (e instanceof AllModelsFailedError) {
        throw e
      }
      if (e instanceof Error) {
        warning(`AI communication error: ${e.message}`)
      }
      return ['', {}]
    }
  }

  private readonly chat_ = async (
    message: string,
    ids: Ids,
    opts?: {reasoning?: boolean | {enabled: boolean; max_tokens?: number}}
  ): Promise<[string, Ids]> => {
    const start = Date.now()
    if (!message) return ['', {}]

    const convId = ids.conversationId || `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const history = this.conversationHistory.get(convId) || []

    const messages: Array<{role: 'system' | 'user' | 'assistant'; content: string}> = []
    const sys = this.buildStaticSystemMessage()
    if (sys) messages.push({role: 'system', content: sys})

    // Include bounded history for multi-turn follow-up threads
    for (const turn of history.slice(-6)) {
      messages.push(turn)
    }
    messages.push({role: 'user', content: message})

    try {
      let {text, response} = await this.requestCompletion(messages, {
        reasoning: opts?.reasoning
      })
      this.recordUsage(response, message, text)
      // OpenRouter free routing can occasionally land on a provider that returns empty content
      // (e.g., reasoning-token truncation or transient stall). Retry once with reasoning off.
      if (!text) {
        warning(`Retrying empty AI response once (previous model=${response?.model || this.currentModel})`)
        const retry = await this.requestCompletion(messages, {reasoning: false})
        text = retry.text
        response = retry.response
        this.recordUsage(response, message, text)
      }
      info(`AI response time: ${Date.now() - start} ms`)

      if (text) {
        history.push({role: 'user', content: message})
        history.push({role: 'assistant', content: text})
        this.conversationHistory.set(convId, history.slice(-8))
        // Prevent unbounded memory growth across long-running container uptime
        if (this.conversationHistory.size > 200) {
          const oldestKey = this.conversationHistory.keys().next().value
          if (oldestKey) this.conversationHistory.delete(oldestKey)
        }
      }

      return [
        text,
        {
          parentMessageId: response?.id,
          conversationId: convId
        }
      ]
    } catch (e: any) {
      error(
        `PRIX OpenRouter error: ${e?.message || e} (Model: ${this.currentModel})`
      )
      return ['', {}]
    }
  }
}
