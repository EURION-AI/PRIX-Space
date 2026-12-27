import {TOKEN_BUDGET} from './types'

/**
 * Smart truncation that cuts at nearest function boundary, export, class, or JSX block
 * instead of blindly truncating at character limit which can cut syntax midway.
 */
export const smartTruncate = (content: string, maxLength: number): string => {
  if (content.length <= maxLength) {
    return content
  }

  const truncated = content.substring(0, maxLength)

  const boundaries = [
    /\nexport\s+(?:const|function|class|interface)\s+\w+/g,
    /\nfunction\s+\w+\s*\(/g,
    /\nconst\s+\w+\s*=\s*(?:async\s+)?\(?/g,
    /\nclass\s+\w+/g,
    /\ninterface\s+\w+/g,
    /\n\/\*\*[\s\S]*?\*\//g,
    /\n\/\/.*$/gm,
    /\n\s*\n/g
  ]

  let bestMatchIndex = -1

  for (const boundary of boundaries) {
    let match
    const regex = new RegExp(boundary.source, boundary.flags)
    while ((match = regex.exec(truncated)) !== null) {
      if (match.index > bestMatchIndex && match.index < maxLength - 100) {
        bestMatchIndex = match.index
      }
    }
  }

  if (bestMatchIndex > 0) {
    return (
      content.substring(0, bestMatchIndex) + '\n... [truncated at boundary]'
    )
  }

  const lastNewline = truncated.lastIndexOf('\n')
  if (lastNewline > maxLength - 200) {
    return content.substring(0, lastNewline) + '\n... [truncated]'
  }

  return truncated + '\n... [truncated]'
}

export const extractRelevantSnippet = (
  content: string,
  searchTerm: string,
  maxLines: number = TOKEN_BUDGET.MAX_SNIPPET_LINES
): string => {
  const lines = content.split('\n')
  const relevantLines: string[] = []
  const lowerSearchTerm = searchTerm.toLowerCase()

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.toLowerCase().includes(lowerSearchTerm)) {
      const start = Math.max(0, i - 3)
      const end = Math.min(lines.length, i + maxLines / 2)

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
