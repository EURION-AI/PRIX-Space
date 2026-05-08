/**
 * LLM PROVIDER INTERFACE
 *
 * Simple interface for LLM providers.
 * No parsing. No validation. No rendering. No business logic.
 * Only: send prompts, receive responses.
 */

export interface LLMProvider {
  /**
   * Send a prompt to the LLM and receive the raw text response.
   * @param prompt - The prompt to send
   * @returns Raw text response from the LLM
   */
  review(prompt: string): Promise<string>
}
