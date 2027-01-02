import {isGeneratedFile} from '../generated-filter'
import {IssueMode, TOKEN_BUDGET} from './types'

export const detectIssueMode = (
  issueTitle: string,
  issueBody: string
): IssueMode => {
  const text = (issueTitle + ' ' + issueBody).toLowerCase()

  if (
    text.includes('button') ||
    text.includes('component') ||
    text.includes('layout') ||
    text.includes('responsive') ||
    text.includes('mobile') ||
    text.includes('nav')
  ) {
    return 'ui'
  }

  if (
    text.includes('api') ||
    text.includes('endpoint') ||
    text.includes('auth') ||
    text.includes('database') ||
    text.includes('server') ||
    text.includes('backend') ||
    text.includes('idempotency') ||
    text.includes('webhook') ||
    /\b(?:post|get|put|patch|delete)\s+\//.test(text)
  ) {
    return 'backend'
  }

  if (
    text.includes('slow') ||
    text.includes('performance') ||
    text.includes('optimize') ||
    text.includes('bundle') ||
    text.includes('render') ||
    text.includes('cache')
  ) {
    return 'performance'
  }

  if (
    text.includes('security') ||
    text.includes('vulnerability') ||
    text.includes('inject') ||
    text.includes('xss') ||
    text.includes('csrf') ||
    text.includes('auth')
  ) {
    return 'security'
  }

  return 'general'
}

export const ISSUE_MODE_PROMPTS: Record<IssueMode, string> = {
  ui: 'Senior frontend engineer. Focus on reusable components, responsive layout, accessibility, and loading/error/empty states.',
  backend:
    'Senior backend engineer. Focus on API contracts, authz, input validation, idempotency, database transactions/migrations, and backwards compatibility.',
  performance:
    'Performance engineer. Focus on measurable bottlenecks, N+1/indexed queries, bounded caching/invalidation, and bundle or render cost.',
  security:
    'Application security engineer. Focus on threat modeling, least privilege, authz checks, parameterized queries, output escaping, and safe defaults.',
  general:
    'Senior full-stack engineer. Propose the smallest incremental plan reusing existing repo helpers and tests.'
}

interface FileScore {
  path: string
  score: number
  reasons: string[]
}

export const heuristicFileSelection = (
  issueTitle: string,
  issueBody: string,
  repoFiles: string[],
  issueMode: IssueMode
): string[] => {
  const text = (issueTitle + ' ' + issueBody).toLowerCase()
  const keywords = text
    .split(/\s+/)
    .filter(w => w.length > 3)
    .slice(0, 5)

  const scoredFiles: FileScore[] = repoFiles.map(filePath => {
    const lowerPath = filePath.toLowerCase()
    let score = 0
    const reasons: string[] = []

    for (const keyword of keywords) {
      if (lowerPath.includes(keyword)) {
        score += 10
        reasons.push(`keyword match: ${keyword}`)
      }
    }

    if (issueMode === 'ui') {
      if (
        lowerPath.includes('/components/') ||
        lowerPath.includes('/component/')
      ) {
        score += 15
        reasons.push('ui component folder')
      }
      if (lowerPath.includes('/pages/') || lowerPath.includes('/page/')) {
        score += 12
        reasons.push('ui page folder')
      }
      if (lowerPath.includes('/layouts/') || lowerPath.includes('/layout/')) {
        score += 10
        reasons.push('layout folder')
      }
      if (
        lowerPath.includes('button') ||
        lowerPath.includes('nav') ||
        lowerPath.includes('header')
      ) {
        score += 8
        reasons.push('ui-related keyword')
      }
    } else if (issueMode === 'backend') {
      if (lowerPath.includes('api')) {
        score += 15
        reasons.push('api folder')
      }
      if (lowerPath.includes('auth')) {
        score += 12
        reasons.push('auth folder')
      }
      if (lowerPath.includes('db') || lowerPath.includes('model')) {
        score += 10
        reasons.push('database folder')
      }
      if (lowerPath.includes('controller') || lowerPath.includes('service')) {
        score += 8
        reasons.push('backend folder')
      }
    } else if (issueMode === 'performance') {
      const isTestConfig = /(?:jest|vitest|eslint|prettier|babel)\.config\./.test(lowerPath)
      if (
        !isTestConfig &&
        (lowerPath.includes('config') ||
          lowerPath.includes('webpack') ||
          lowerPath.includes('vite'))
      ) {
        score += 15
        reasons.push('config folder')
      }
      if (lowerPath.includes('cache')) {
        score += 12
        reasons.push('cache folder')
      }
    } else if (issueMode === 'security') {
      if (lowerPath.includes('auth') || lowerPath.includes('middleware')) {
        score += 15
        reasons.push('security-critical folder')
      }
      if (lowerPath.includes('validation')) {
        score += 12
        reasons.push('validation folder')
      }
    }

    const filename = filePath.split('/').pop() || ''
    if (
      filename === 'index.ts' ||
      filename === 'index.js' ||
      filename === 'index.tsx'
    ) {
      score += 5
      reasons.push('index file')
    }
    if (!filePath.includes('/')) {
      score += 3
      reasons.push('root file')
    }

    if (
      issueMode === 'ui' &&
      (filePath.endsWith('.tsx') || filePath.endsWith('.jsx'))
    ) {
      score += 5
      reasons.push('react component extension')
    }
    if (
      issueMode === 'backend' &&
      (filePath.endsWith('.ts') || filePath.endsWith('.js'))
    ) {
      score += 3
      reasons.push('backend extension')
    }

    return {path: filePath, score, reasons}
  })

  scoredFiles.sort((a, b) => b.score - a.score)

  const topFiles = scoredFiles
    .filter(f => f.score > 0)
    .slice(0, TOKEN_BUDGET.MAX_RETRIEVED_FILES)
    .map(f => f.path)

  console.log(
    '[HEURISTIC SELECTION] Top files:',
    topFiles.map((path, i) => ({
      rank: i + 1,
      path,
      score: scoredFiles.find(f => f.path === path)?.score,
      reasons: scoredFiles.find(f => f.path === path)?.reasons
    }))
  )

  return topFiles
}

export const validateFileExistsInTree = (
  filePath: string,
  repoFiles: string[]
): boolean => {
  const normalizedPath = filePath.replace(/^\//, '').replace(/\\/g, '/')
  return repoFiles.some(
    f => f.replace(/^\//, '').replace(/\\/g, '/') === normalizedPath
  )
}

export const SENSITIVE_FILE_PATTERNS = [
  /\.env$/,
  /\.env\./,
  /credentials/,
  /secret/,
  /private.*key/,
  /\.pem$/,
  /\.key$/,
  /password/,
  /token/,
  /\.aws/,
  /\.ssh/
]

export const IGNORED_PATTERNS = [
  /(?:^|\/)node_modules(?:\/|$)/,
  /(?:^|\/)dist(?:\/|$)/,
  /(?:^|\/)build(?:\/|$)/,
  /(?:^|\/)\.next(?:\/|$)/,
  /(?:^|\/)coverage(?:\/|$)/,
  /\.min\.js$/,
  /\.bundle\.js$/,
  /\.generated\./,
  /(?:^|\/)vendor(?:\/|$)/,
  /\.map$/,
  /\.snap$/,
  /(?:^|\/)__pycache__(?:\/|$)/,
  /\.pyc$/,
  /\.egg-info(?:\/|$)/,
  /(?:^|\/)target(?:\/|$)/,
  /(?:^|\/)out(?:\/|$)/,
  /(?:^|\/)\.cache(?:\/|$)/,
  /(?:^|\/)\.vscode(?:\/|$)/,
  /(?:^|\/)\.idea(?:\/|$)/,
  /(?:^|\/)\.DS_Store$/,
  /(?:^|\/)Thumbs\.db$/
]

export const shouldIgnorePath = (path: string): boolean => {
  if (isGeneratedFile(path)) {
    return true
  }
  for (const pattern of SENSITIVE_FILE_PATTERNS) {
    if (pattern.test(path)) {
      return true
    }
  }
  for (const pattern of IGNORED_PATTERNS) {
    if (pattern.test(path)) {
      return true
    }
  }
  return false
}
