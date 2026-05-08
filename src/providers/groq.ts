/**
 * GROQ LLM PROVIDER
 *
 * Simple Groq provider implementation.
 * Sends prompts, receives raw text responses.
 */

import {LLMProvider} from './base'
import {
  ChatGPTAPI as AIClient,
  ChatMessage,
  SendMessageOptions
} from 'chatgpt'
import {AIOptions} from '../options'

export class GroqProvider implements LLMProvider {
  private api: AIClient | null = null
  private readonly aiOptions: AIOptions
  private readonly systemMessage: string

  constructor(aiOptions: AIOptions, systemMessage: string) {
    this.aiOptions = aiOptions
    this.systemMessage = systemMessage
    this.initClient()
  }

  private initClient(): void {
    const apiKey = process.env.GROQ_API_KEY || process.env.AI_API_KEY
    if (!apiKey) {
      throw new Error("Missing 'GROQ_API_KEY' or 'AI_API_KEY'")
    }

    this.api = new AIClient({
      apiBaseUrl: process.env.API_BASE_URL || 'https://api.groq.com/openai/v1',
      systemMessage: this.systemMessage,
      apiKey,
      apiOrg: process.env.AI_API_ORG || undefined,
      debug: false,
      maxModelTokens: 128000,
      maxResponseTokens: 600,
      completionParams: {
        temperature: 0.3,
        model: this.aiOptions.model
      }
    })
  }

  async review(prompt: string): Promise<string> {
    if (!this.api) {
      throw new Error('AI client is not initialized')
    }

    const opts: SendMessageOptions = {
      timeoutMs: 60000
    }

    try {
      const response: ChatMessage = await this.api.sendMessage(prompt, opts)
      return response.text
    } catch (error: any) {
      throw new Error(`Groq API error: ${error.message}`)
    }
  }
}
