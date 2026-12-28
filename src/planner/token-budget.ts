import {TOKEN_BUDGET} from './types'
import {smartTruncateCode, normalizeNewlines} from '../boundary-utils'

/**
 * Smart truncation that cuts at nearest function boundary, export, class, or block
 * instead of blindly truncating at character limit which can cut syntax midway.
 */
export const smartTruncate = (content: string, maxLength: number): string => {
  return smartTruncateCode(content, maxLength, '\n... [truncated at boundary]')
}

export const extractRelevantSnippet = (
  content: string,
  searchTerm: string,
  maxLines: number = TOKEN_BUDGET.MAX_SNIPPET_LINES
): string => {
  const lines = normalizeNewlines(content).split('\n')
  const relevantLines: string[] = []
  const lowerSearchTerm = searchTerm.toLowerCase()

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.toLowerCase().includes(lowerSearchTerm)) {
      const start = Math.max(0, i - 3)
      const end = Math.min(lines.length, i + Math.ceil(maxLines / 2))

      for (let j = start; j < end; j++) {
        if (!relevantLines.includes(lines[j])) {
          relevantLines.push(lines[j])
        }
      }

      if (relevantLines.length >= maxLines) break
    }
  }

  return relevantLines.slice(0, maxLines).join('\n')
}
