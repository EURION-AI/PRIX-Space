export const splitPatch = (patch: string | null | undefined): string[] => {
  if (patch == null) return []
  const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@).*$/gm
  const result: string[] = []
  let last = -1
  let match: RegExpExecArray | null
  while ((match = pattern.exec(patch)) !== null) {
    if (last === -1) {
      last = match.index
    } else {
      result.push(patch.substring(last, match.index))
      last = match.index
    }
  }
  if (last !== -1) result.push(patch.substring(last))
  return result
}

export const patchStartEndLine = (
  patch: string
): {
  oldHunk: {startLine: number; endLine: number}
  newHunk: {startLine: number; endLine: number}
} | null => {
  const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@)/gm
  const match = pattern.exec(patch)
  if (match == null) return null
  const oldBegin = parseInt(match[2])
  const oldDiff = parseInt(match[3])
  const newBegin = parseInt(match[4])
  const newDiff = parseInt(match[5])
  return {
    oldHunk: {startLine: oldBegin, endLine: oldBegin + oldDiff - 1},
    newHunk: {startLine: newBegin, endLine: newBegin + newDiff - 1}
  }
}

export const cleanAndCondenseHunk = (patch: string): string | null => {
  const hunkInfo = patchStartEndLine(patch)
  if (hunkInfo == null) return null

  const lines = patch.split('\n').slice(1)
  if (lines[lines.length - 1] === '') lines.pop()

  let newLine = hunkInfo.newHunk.startLine
  const unifiedLines: string[] = []
  let importLines: string[] = []
  let inMultiLineComment = false

  const flushImports = () => {
    if (importLines.length > 0) {
      if (importLines.length > 5) {
        unifiedLines.push(
          `  // [... ${importLines.length} lines of standard imports collapsed for review ...]`
        )
      } else {
        unifiedLines.push(...importLines)
      }
      importLines = []
    }
  }

  for (const line of lines) {
    if (line === '') continue
    const prefix = line.charAt(0)
    const contentLine = line.substring(1)
    const isImportLine = /^\s*import\b|^\s*\}\s*from\s*['"]/.test(contentLine)

    if (prefix === '+' || prefix === ' ') {
      let cleanContent = contentLine
      if (inMultiLineComment) {
        const commentEndIndex = cleanContent.indexOf('*/')
        if (commentEndIndex !== -1) {
          cleanContent = cleanContent.substring(commentEndIndex + 2)
          inMultiLineComment = false
        } else {
          newLine++
          continue
        }
      }
      const commentStartIndex = cleanContent.indexOf('/*')
      if (commentStartIndex !== -1) {
        const commentEndIndex = cleanContent.indexOf('*/', commentStartIndex + 2)
        if (commentEndIndex !== -1) {
          cleanContent =
            cleanContent.substring(0, commentStartIndex) +
            cleanContent.substring(commentEndIndex + 2)
        } else {
          cleanContent = cleanContent.substring(0, commentStartIndex)
          inMultiLineComment = true
        }
      }
      const doubleSlashIndex = cleanContent.indexOf('//')
      if (doubleSlashIndex !== -1 && !/https?:\/\//.test(cleanContent)) {
        cleanContent = cleanContent.substring(0, doubleSlashIndex)
      }

      if (isImportLine) {
        importLines.push(
          prefix === '+'
            ? `+ ${newLine}: ${contentLine}`
            : `  ${newLine}: ${contentLine}`
        )
        newLine++
        continue
      }
      flushImports()

      if (cleanContent.trim().length === 0 && prefix === ' ') {
        newLine++
        continue
      }
      unifiedLines.push(
        prefix === '+'
          ? `+ ${newLine}: ${cleanContent}`
          : `  ${newLine}: ${cleanContent}`
      )
      newLine++
    } else if (prefix === '-') {
      flushImports()
      let cleanContent = contentLine
      if (inMultiLineComment) {
        const commentEndIndex = cleanContent.indexOf('*/')
        if (commentEndIndex !== -1) {
          cleanContent = cleanContent.substring(commentEndIndex + 2)
          inMultiLineComment = false
        } else {
          continue
        }
      }
      const commentStartIndex = cleanContent.indexOf('/*')
      if (commentStartIndex !== -1) {
        const commentEndIndex = cleanContent.indexOf('*/', commentStartIndex + 2)
        if (commentEndIndex !== -1) {
          cleanContent =
            cleanContent.substring(0, commentStartIndex) +
            cleanContent.substring(commentEndIndex + 2)
        } else {
          cleanContent = cleanContent.substring(0, commentStartIndex)
          inMultiLineComment = true
        }
      }
      const doubleSlashIndex = cleanContent.indexOf('//')
      if (doubleSlashIndex !== -1 && !/https?:\/\//.test(cleanContent)) {
        cleanContent = cleanContent.substring(0, doubleSlashIndex)
      }
      if (cleanContent.trim().length > 0) {
        unifiedLines.push(`- ${cleanContent}`)
      }
    } else {
      flushImports()
      unifiedLines.push(line)
    }
  }

  flushImports()
  return unifiedLines.join('\n')
}

export const parsePatch = (
  patch: string
): {oldHunk: string; newHunk: string} | null => {
  const hunkInfo = patchStartEndLine(patch)
  if (hunkInfo == null) return null

  const oldHunkLines: string[] = []
  const newHunkLines: string[] = []
  let newLine = hunkInfo.newHunk.startLine
  const lines = patch.split('\n').slice(1)
  if (lines[lines.length - 1] === '') lines.pop()

  const skipStart = 3
  const skipEnd = 3
  let currentLine = 0
  const removalOnly = !lines.some(line => line.startsWith('+'))

  for (const line of lines) {
    currentLine++
    if (line.startsWith('-')) {
      oldHunkLines.push(line.substring(1))
    } else if (line.startsWith('+')) {
      newHunkLines.push(`${newLine}: ${line.substring(1)}`)
      newLine++
    } else {
      oldHunkLines.push(line)
      if (
        removalOnly ||
        (currentLine > skipStart && currentLine <= lines.length - skipEnd)
      ) {
        newHunkLines.push(`${newLine}: ${line}`)
      } else {
        newHunkLines.push(line)
      }
      newLine++
    }
  }

  return {oldHunk: oldHunkLines.join('\n'), newHunk: newHunkLines.join('\n')}
}

export const isSmallNonLogicHunk = (hunk: string): boolean => {
  const lines = hunk
    .split('\n')
    .filter(l => l.startsWith('+') || l.startsWith('-'))
  if (lines.length > 5) return false
  const logicPatterns = [
    /\b(if|else|for|while|switch|case|break|return|throw|try|catch|finally|async|await|function|class|const|let|var)\b/,
    /[\+\-\*\/\=\!\&\|\>\<]=?/,
    /\b(true|false|null|undefined)\b/
  ]
  return !lines.some(l => logicPatterns.some(p => p.test(l.slice(1))))
}

export const validateLineRange = (
  startLine: number,
  endLine: number,
  patches: Array<[number, number, string]>
): boolean => {
  for (const [patchStart, patchEnd] of patches) {
    if (startLine >= patchStart && endLine <= patchEnd) {
      return true
    }
  }
  return false
}
