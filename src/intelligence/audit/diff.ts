import type {AuditDiffSummary} from './types'

/**
 * Compares two sets of finding keys to classify new, resolved, unchanged, and reopened items.
 */
export function compareAuditFindings(
  currentKeys: string[],
  previousOpenKeys: Set<string>,
  previouslyResolvedKeys: Set<string>
): AuditDiffSummary {
  const currentSet = new Set(currentKeys)
  const newKeys: string[] = []
  const reopenedKeys: string[] = []
  let unchangedCount = 0

  for (const key of currentSet) {
    if (previousOpenKeys.has(key)) {
      unchangedCount++
    } else if (previouslyResolvedKeys.has(key)) {
      reopenedKeys.push(key)
    } else {
      newKeys.push(key)
    }
  }

  const resolvedKeys = Array.from(previousOpenKeys).filter(k => !currentSet.has(k))
  return {
    newCount: newKeys.length,
    resolvedCount: resolvedKeys.length,
    unchangedCount,
    reopenedCount: reopenedKeys.length,
    newKeys,
    resolvedKeys,
    reopenedKeys
  }
}
