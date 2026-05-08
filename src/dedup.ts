/**
 * SIMPLE INFRASTRUCTURE DEDUPLICATION
 *
 * Prevents duplicate webhook processing and comment posting.
 * No semantic deduplication - only infrastructure reliability.
 */

class SimpleDedup {
  private processedWebhooks: Set<string> = new Set()
  private processedComments: Set<string> = new Set()

  /**
   * Check if webhook was already processed
   */
  isWebhookProcessed(webhookId: string): boolean {
    return this.processedWebhooks.has(webhookId)
  }

  /**
   * Mark webhook as processed
   */
  markWebhookProcessed(webhookId: string): void {
    this.processedWebhooks.add(webhookId)
  }

  /**
   * Check if comment was already posted
   */
  isCommentPosted(commentKey: string): boolean {
    return this.processedComments.has(commentKey)
  }

  /**
   * Mark comment as posted
   */
  markCommentPosted(commentKey: string): void {
    this.processedComments.add(commentKey)
  }

  /**
   * Cleanup old entries
   */
  cleanup(): void {
    if (this.processedWebhooks.size > 1000) {
      this.processedWebhooks.clear()
    }
    if (this.processedComments.size > 1000) {
      this.processedComments.clear()
    }
  }

  /**
   * Clear all deduplication state
   */
  clear(): void {
    this.processedWebhooks.clear()
    this.processedComments.clear()
  }
}

const dedup = new SimpleDedup()

export function isWebhookProcessed(webhookId: string): boolean {
  return dedup.isWebhookProcessed(webhookId)
}

export function markWebhookProcessed(webhookId: string): void {
  dedup.markWebhookProcessed(webhookId)
}

export function isCommentPosted(commentKey: string): boolean {
  return dedup.isCommentPosted(commentKey)
}

export function markCommentPosted(commentKey: string): void {
  dedup.markCommentPosted(commentKey)
}

export function cleanupDedup(): void {
  dedup.cleanup()
}

export function clearDedup(): void {
  dedup.clear()
}
