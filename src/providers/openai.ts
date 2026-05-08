/**
 * OPENAI LLM PROVIDER
 *
 * Simple OpenAI provider implementation.
 * Sends prompts, receives raw text responses.
 */

import {LLMProvider} from './base'
import {AIOptions} from '../options'
import OpenAI from 'openai'

export class OpenAIProvider implements LLMProvider {
  private client: OpenAI | null = null
  private readonly aiOptions: AIOptions
  private readonly systemMessage: string

  constructor(aiOptions: AIOptions, systemMessage: string) {
    this.aiOptions = aiOptions
    this.systemMessage = systemMessage
    this.initClient()
  }

  private initClient(): void {
    const apiKey = process.env.OPENAI_API_KEY || process.env.AI_API_KEY
    if (!apiKey) {
      throw new Error("Missing 'OPENAI_API_KEY' or 'AI_API_KEY'")
    }

    this.client = new OpenAI({
      apiKey,
      baseURL: process.env.OPENAI_API_BASE_URL || undefined
    })
  }

  async review(prompt: string): Promise<string> {
    if (!this.client) {
      throw new Error('AI client is not initialized')
    }

    try {
      const response = await this.client.chat.completions.create({
        model: this.aiOptions.model,
        messages: [
          {role: 'system', content: this.systemMessage},
          {role: 'user', content: prompt}
        ],
        temperature: 0.3,
        max_tokens: 600
      })

      return response.choices[0]?.message?.content || ''
    } catch (error: any) {
      throw new Error(`OpenAI API error: ${error.message}`)
    }
  }
}
