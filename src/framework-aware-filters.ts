export type FilterAction = 'suppress' | 'collapse' | 'summary_only' | 'allow'

export interface SuppressionRule {
  id: string
  frameworks?: string[]
  fileMatch: string[]
  issueMatch: {
    types?: string[]
    titleMatch?: RegExp
    severityMatch?: string[]
  }
  contentMatch: RegExp
  action: FilterAction
}

export interface UpliftRule {
  id: string
  fileMatch: string[]
  contentMatch: RegExp
  minConfidence: number
  boostTo: number
}

export interface FilterResult {
  action: FilterAction
  ruleId?: string
  framework?: string
  confidenceOverride?: number
}

export interface IssueInput {
  title: string
  severity: string
  type: string
  confidence: number
}

const suppressionRules: SuppressionRule[] = [
  {
    id: 'alternates-types',
    frameworks: ['nextjs'],
    fileMatch: ['**/*.tsx', '**/*.ts'],
    issueMatch: {types: ['security']},
    contentMatch: /alternates\.types|text\/markdown/,
    action: 'suppress'
  },
  {
    id: 'missing-use-client',
    frameworks: ['nextjs'],
    fileMatch: ['**/*.tsx'],
    issueMatch: {
      types: ['syntax'],
      titleMatch: /use client|client component/i
    },
    contentMatch: /from ['"]next\/navigation['"]|useSearchParams|usePathname/,
    action: 'suppress'
  },
  {
    id: 'canonical-open-redirect',
    frameworks: ['nextjs'],
    fileMatch: ['**/*.tsx', '**/*.ts'],
    issueMatch: {
      types: ['security'],
      titleMatch: /redirect|canonical/i
    },
    contentMatch: /canonical:\s*['"]https?:\/\//,
    action: 'suppress'
  },
  {
    id: 'middleware-redirect',
    frameworks: ['nextjs'],
    fileMatch: ['**/middleware.ts', '**/*.middleware.ts'],
    issueMatch: {
      types: ['security'],
      titleMatch: /redirect/i
    },
    contentMatch: /request\.url|NextResponse\.redirect|NextResponse\.next/,
    action: 'suppress'
  },
  {
    id: 'metadata-route-exposure',
    frameworks: ['nextjs'],
    fileMatch: ['**/route.ts'],
    issueMatch: {
      types: ['security'],
      titleMatch: /expos|endpoint/i
    },
    contentMatch: /.*/,
    action: 'collapse'
  },
  {
    id: 'llms-txt-content-type',
    frameworks: ['nextjs'],
    fileMatch: ['**/*llms.txt*'],
    issueMatch: {
      titleMatch: /expos|content.type|plain/i
    },
    contentMatch: /text\/plain|llms\.txt/,
    action: 'suppress'
  },
  {
    id: 'heading-level-change',
    frameworks: ['nextjs'],
    fileMatch: ['**/*.tsx'],
    issueMatch: {
      types: ['code'],
      titleMatch: /heading|h1|h2/i
    },
    contentMatch: /motion\.h|<h[1-6]/,
    action: 'collapse'
  },
  {
    id: 'empty-slug-catchall',
    frameworks: ['nextjs'],
    fileMatch: ['**/route.ts'],
    issueMatch: {
      types: ['code', 'logic'],
      titleMatch: /slug|empty/i
    },
    contentMatch: /slug\?\.join|catchAll|\[\[\.\.\./,
    action: 'collapse'
  },
  {
    id: 'sync-token-estimate',
    fileMatch: ['**/*.ts', '**/*.tsx'],
    issueMatch: {
      types: ['performance'],
      titleMatch: /token|sync|blocking/i
    },
    contentMatch: /estimateTokenCount|Math\.ceil.*length/,
    action: 'collapse'
  },
  {
    id: 'description-copy',
    frameworks: ['nextjs'],
    fileMatch: ['**/layout.tsx', '**/page.tsx'],
    issueMatch: {
      types: ['code'],
      titleMatch: /description|open graph|meta/i
    },
    contentMatch: /metadata\.description|export const metadata|og:/,
    action: 'summary_only'
  },
  {
    id: 'inventory-get-null',
    fileMatch: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    issueMatch: {
      types: ['runtime', 'null-safety'],
      titleMatch: /get\(|undefined|null/i
    },
    contentMatch: /\.get\(/,
    action: 'allow'
  },
  {
    id: 'type-assertion-as',
    fileMatch: ['**/*.ts', '**/*.tsx'],
    issueMatch: {
      titleMatch: /type assertion|as keyword/i
    },
    contentMatch: /\s+as\s+/,
    action: 'collapse'
  },
  {
    id: 'general-input-validation',
    fileMatch: ['**/*.ts', '**/*.tsx'],
    issueMatch: {
      titleMatch: /missing input validation|validate.*input/i
    },
    contentMatch: /.*/,
    action: 'collapse'
  },
  {
    id: 'minor-inefficient-array-copy',
    fileMatch: ['**/*.ts', '**/*.tsx'],
    issueMatch: {
      titleMatch: /inefficient array copy|array copy/i
    },
    contentMatch: /.*/,
    action: 'collapse'
  },
  {
    id: 'console-typo',
    fileMatch: ['**/*.ts', '**/*.tsx'],
    issueMatch: {
      titleMatch: /typo|console warning/i
    },
    contentMatch: /console\.(log|warn|error)/,
    action: 'collapse'
  },
  {
    id: 'autofix-category-limit',
    issueMatch: {
      types: ['performance', 'security', 'reliability', 'syntax']
    },
    fileMatch: ['**/*'],
    contentMatch: /.*/,
    action: 'allow'
  }
]

const upliftRules: UpliftRule[] = [
  {
    id: 'dangerous-html',
    fileMatch: ['**/*.tsx', '**/*.ts', '**/*.jsx'],
    contentMatch: /dangerouslySetInnerHTML/,
    minConfidence: 0.6,
    boostTo: 0.95
  },
  {
    id: 'raw-sql-concat',
    fileMatch: ['**/*.ts', '**/*.js'],
    contentMatch: /SELECT.*\$\{|INSERT.*\$\{|UPDATE.*\$\{/,
    minConfidence: 0.5,
    boostTo: 0.95
  },
  {
    id: 'eval-user-input',
    fileMatch: ['**/*.ts', '**/*.js', '**/*.tsx', '**/*.jsx'],
    contentMatch: /\beval\(/,
    minConfidence: 0.5,
    boostTo: 0.95
  },
  {
    id: 'ssrf-fetch',
    fileMatch: ['**/*.ts', '**/*.js'],
    contentMatch: /fetch\(.*req\.|axios\.get\(.*req\.|request\.url/,
    minConfidence: 0.6,
    boostTo: 0.9
  },
  {
    id: 'exec-command',
    fileMatch: ['**/*.ts', '**/*.js'],
    contentMatch: /(exec|spawn|execSync)\(/,
    minConfidence: 0.5,
    boostTo: 0.95
  }
]

class SuppressionStats {
  private byRule = new Map<
    string,
    {suppressed: number; collapsed: number; summaryOnly: number; total: number}
  >()
  private byModel = new Map<string, number>()
  private byFramework = new Map<string, number>()

  record(
    ruleId: string,
    action: FilterAction,
    model?: string,
    framework?: string
  ): void {
    const entry = this.byRule.get(ruleId) || {
      suppressed: 0,
      collapsed: 0,
      summaryOnly: 0,
      total: 0
    }
    entry.total++
    if (action === 'suppress') entry.suppressed++
    else if (action === 'collapse') entry.collapsed++
    else if (action === 'summary_only') entry.summaryOnly++
    this.byRule.set(ruleId, entry)

    if (model) {
      this.byModel.set(model, (this.byModel.get(model) || 0) + 1)
    }
    if (framework) {
      this.byFramework.set(
        framework,
        (this.byFramework.get(framework) || 0) + 1
      )
    }
  }

  getReport(): string {
    const rules = Array.from(this.byRule.entries())
      .map(
        ([id, s]) =>
          `${id}: ${s.suppressed} suppressed, ${s.collapsed} collapsed, ${s.summaryOnly} summary_only (${s.total} total)`
      )
      .join('\n')
    const models = Array.from(this.byModel.entries())
      .map(([m, c]) => `${m}: ${c}`)
      .join(', ')
    const frameworks = Array.from(this.byFramework.entries())
      .map(([f, c]) => `${f}: ${c}`)
      .join(', ')
    return `Rules:\n${rules}\nModels: ${models}\nFrameworks: ${frameworks}`
  }

  reset(): void {
    this.byRule.clear()
    this.byModel.clear()
    this.byFramework.clear()
  }
}

export const suppressionStats = new SuppressionStats()

function matchGlob(pattern: string, filename: string): boolean {
  if (pattern === '**/*') return true
  const parts = pattern.split('/')
  const fparts = filename.replace(/\\/g, '/').split('/')
  if (parts[0] === '**') {
    const suffix = parts.slice(1).join('/')
    if (suffix.startsWith('*.')) {
      return filename.endsWith(suffix.slice(1))
    }
    return filename.endsWith('/' + suffix) || filename === suffix
  }
  if (pattern.startsWith('*.')) {
    return filename.endsWith(pattern.slice(1))
  }
  return filename === pattern
}

function matchIssue(rule: SuppressionRule, issue: IssueInput): boolean {
  if (rule.issueMatch.types && !rule.issueMatch.types.includes(issue.type)) {
    return false
  }
  if (
    rule.issueMatch.severityMatch &&
    !rule.issueMatch.severityMatch.includes(issue.severity)
  ) {
    return false
  }
  if (
    rule.issueMatch.titleMatch &&
    !rule.issueMatch.titleMatch.test(issue.title)
  ) {
    return false
  }
  return true
}

export function filterFrameworkFalsePositives(
  issue: IssueInput,
  filename: string,
  patches: Array<[number, number, string]>,
  modelName?: string
): FilterResult {
  const patchText = patches
    .map(p => p[2])
    .join('\n')
    .toLowerCase()

  for (const rule of suppressionRules) {
    const fileOk = rule.fileMatch.some(p => matchGlob(p, filename))
    if (!fileOk) continue

    if (!matchIssue(rule, issue)) continue

    if (!rule.contentMatch.test(patchText)) continue

    suppressionStats.record(
      rule.id,
      rule.action,
      modelName,
      rule.frameworks?.[0]
    )
    return {
      action: rule.action,
      ruleId: rule.id,
      framework: rule.frameworks?.[0]
    }
  }

  for (const rule of upliftRules) {
    const fileOk = rule.fileMatch.some(p => matchGlob(p, filename))
    if (!fileOk) continue
    if (!rule.contentMatch.test(patchText)) continue
    if (issue.confidence < rule.minConfidence) continue

    const boosted = Math.max(issue.confidence, rule.boostTo)
    suppressionStats.record(rule.id, 'allow', modelName)
    return {action: 'allow', ruleId: rule.id, confidenceOverride: boosted}
  }

  return {action: 'allow'}
}
