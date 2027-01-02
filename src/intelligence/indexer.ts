/**
 * Reusable Repository Indexing Layer (Phases 3, 4 & 5)
 *
 * Indexes authorized, revision-pinned repository trees deterministically without
 * storing raw source code in PostgreSQL.
 *
 * Features:
 *   - Supports TypeScript, JavaScript, React, Next.js, Python, SQL, and manifests.
 *   - Incremental updates keyed by Git blob SHA (skips unchanged blobs).
 *   - Reverse dependency graph invalidation when exports/symbols change.
 *   - Respects .prix.yml ignore globs, generated/binary/dependency dirs, size limits.
 *   - Strict tenant isolation by (installation_id, repository_id, commit_sha).
 */

import {db} from '../supabase'
import {ignored, type PrixConfig} from '../prix-config'
import type {AuthorizedRepoContext} from './auth'
import {isTestFile, moduleStem, normalizeImportStem} from './paths'
export {isTestFile} from './paths'

export interface RouteDef {
  method: string
  path: string
  line: number
  bodyKeys?: string[]
}

export interface SymbolDef {
  name: string
  kind: 'function' | 'class' | 'interface' | 'type' | 'const' | 'component' | 'handler'
  line: number
  exported: boolean
}

export interface DbRef {
  table: string
  operation: 'select' | 'insert' | 'update' | 'delete' | 'ddl' | 'unknown'
  line: number
}

export interface SecuritySignal {
  rule: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  category: 'security' | 'database' | 'reliability'
  line: number
  summary: string
}

export interface IndexedFileEntry {
  filePath: string
  blobSha: string
  language: string
  byteSize: number
  imports: string[]
  exports: string[]
  symbols: SymbolDef[]
  calls: string[]
  routes: RouteDef[]
  dbRefs: DbRef[]
  testRefs: string[]
  dependencies: string[]
  complexity: number
  lineCount: number
  securitySignals?: SecuritySignal[]
}

export interface RepositoryIndexResult {
  installationId: number
  repositoryId: number
  repoFullName: string
  commitSha: string
  entries: IndexedFileEntry[]
  reusedCount: number
  indexedCount: number
  excludedPaths: string[]
  truncated: boolean
  invalidatedDependents: string[]
}

const MAX_INDEX_FILES = 200
const MAX_FILE_BYTES = 100_000
const INDEX_VERSION = 4

const CODE_COMPLEXITY_LANGS = new Set([
  'typescript', 'tsx', 'javascript', 'jsx', 'python', 'go', 'rust',
  'java', 'kotlin', 'csharp', 'php', 'ruby', 'cpp', 'c', 'scala', 'swift', 'dart'
])

const SKIP_DIRS = [
  'node_modules/',
  '.git/',
  '.next/',
  'dist/',
  'build/',
  'lib/',
  'out/',
  'coverage/',
  '.pytest_cache/',
  '__pycache__/',
  '.venv/',
  'venv/',
  '.jest-cache/',
  'vendor/'
]

const SKIP_EXT_RE = /\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|tar|gz|mp4|mp3|woff2?|ttf|eot|lock|map|min\.js|min\.css|generated\.ts)$/i
const SECRET_FILE_RE = /(^|\/)(\.env($|\.)|.*\.pem$|.*\.key$|.*credentials.*\.json$|id_rsa)/i

export function detectLanguage(filePath: string): string | null {
  const lower = filePath.toLowerCase()
  const base = lower.split('/').pop() || lower
  if (lower.endsWith('.tsx')) return 'tsx'
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'typescript'
  if (lower.endsWith('.jsx')) return 'jsx'
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript'
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) return 'python'
  if (lower.endsWith('.go')) return 'go'
  if (lower.endsWith('.rs')) return 'rust'
  if (lower.endsWith('.java')) return 'java'
  if (lower.endsWith('.kt') || lower.endsWith('.kts')) return 'kotlin'
  if (lower.endsWith('.cs')) return 'csharp'
  if (/\.(cpp|cc|cxx|hpp|hh|hxx)$/.test(lower)) return 'cpp'
  if (/\.(c|h)$/.test(lower)) return 'c'
  if (lower.endsWith('.rb')) return 'ruby'
  if (lower.endsWith('.php')) return 'php'
  if (lower.endsWith('.swift')) return 'swift'
  if (lower.endsWith('.scala')) return 'scala'
  if (lower.endsWith('.dart')) return 'dart'
  if (/\.(sh|bash|zsh)$/.test(lower)) return 'shell'
  if (lower.endsWith('.sql')) return 'sql'
  if (lower.endsWith('.prisma')) return 'prisma'
  if (lower.endsWith('.graphql') || lower.endsWith('.gql')) return 'graphql'
  if (lower.endsWith('.proto')) return 'protobuf'
  if (/\.(ya?ml)$/.test(lower)) return 'yaml'
  if (lower.endsWith('.toml')) return 'toml'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html'
  if (/\.(css|scss|sass|less)$/.test(lower)) return 'css'
  if (base === 'package.json' || base === 'tsconfig.json' || lower.endsWith('.json')) return 'json'
  if (base === 'requirements.txt') return 'requirements'
  if (base === 'go.mod') return 'gomod'
  if (base === 'cargo.toml') return 'toml'
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile'
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'markdown'
  return null
}

export function shouldSkipPath(filePath: string, config?: PrixConfig): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (SKIP_DIRS.some(prefix => norm.startsWith(prefix) || norm.includes('/' + prefix))) return true
  if (SKIP_EXT_RE.test(norm)) return true
  if (SECRET_FILE_RE.test(norm)) return true
  if (config && ignored(config, norm)) return true
  return false
}

function uniqueCap(items: string[], max = 60): string[] {
  return Array.from(new Set(items.filter(Boolean))).slice(0, max)
}

function estimateComplexity(content: string): number {
  const matches = content.match(/\b(if|else\s+if|for|while|case|catch|elif|except)\b|&&|\|\||\?/g)
  return 1 + (matches ? matches.length : 0)
}

/**
 * Deterministically extracts structural metadata from source text without retaining raw code.
 */
export function extractFileMetadata(
  filePath: string,
  blobSha: string,
  content: string,
  byteSize?: number
): IndexedFileEntry {
  const language = detectLanguage(filePath) || 'text'
  const lines = content.split(/\r?\n/)
  const imports: string[] = []
  const exports: string[] = []
  const symbols: SymbolDef[] = []
  const calls: string[] = []
  const routes: RouteDef[] = []
  const dbRefs: DbRef[] = []
  const testRefs: string[] = []
  const dependencies: string[] = []
  const securitySignals: SecuritySignal[] = []
  const addSignal = (s: SecuritySignal) => {
    if (securitySignals.length < 30 && !securitySignals.some(x => x.rule === s.rule && x.line === s.line)) {
      securitySignals.push(s)
    }
  }

  if (language === 'json' && filePath.endsWith('package.json')) {
    try {
      const pkg = JSON.parse(content)
      const deps = Object.keys({...pkg.dependencies, ...pkg.devDependencies})
      dependencies.push(...deps.slice(0, 120))
    } catch {
      // Ignore malformed package.json
    }
  } else if (language === 'requirements') {
    for (const line of lines) {
      const m = line.trim().match(/^([A-Za-z0-9_.-]+)/)
      if (m && !line.trim().startsWith('#')) dependencies.push(m[1])
    }
  } else if (language === 'sql') {
    const createdTables: Array<{name: string; line: number}> = []
    const rlsTables = new Set<string>()
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const ddl = line.match(/\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      if (ddl) dbRefs.push({table: ddl[1].toLowerCase(), operation: 'ddl', line: lineNo})
      const createTbl = line.match(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      if (createTbl) createdTables.push({name: createTbl[1].toLowerCase(), line: lineNo})
      const rlsTbl = line.match(/\bALTER\s+TABLE\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i)
      if (rlsTbl) rlsTables.add(rlsTbl[1].toLowerCase())
      if (/\bDROP\s+TABLE\b/i.test(line) && !/--\s*safe-drop/i.test(line)) {
        addSignal({rule: 'sql-drop-table', severity: 'high', category: 'database', line: lineNo, summary: 'Destructive DROP TABLE statement in SQL migration'})
      }
      if (/\bSECURITY\s+DEFINER\b/i.test(line)) {
        addSignal({rule: 'sql-security-definer', severity: 'high', category: 'security', line: lineNo, summary: 'SECURITY DEFINER function bypasses Row Level Security'})
      }
    })
    for (const tbl of createdTables) {
      if (!rlsTables.has(tbl.name)) {
        addSignal({rule: 'sql-missing-rls', severity: 'high', category: 'security', line: tbl.line, summary: `Table \`${tbl.name}\` created without ENABLE ROW LEVEL SECURITY`})
      }
    }
  } else if (['typescript', 'tsx', 'javascript', 'jsx'].includes(language)) {
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      // Imports
      const imp = line.match(/(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/)
      if (imp) {
        imports.push(imp[1])
        if (!imp[1].startsWith('.') && !imp[1].startsWith('@/')) {
          dependencies.push(imp[1].startsWith('@') ? imp[1].split('/').slice(0, 2).join('/') : imp[1].split('/')[0])
        }
      }
      const req = line.match(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/)
      if (req) imports.push(req[1])

      // Declarations & Exports
      const fn = line.match(/^\s*(export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/)
      if (fn) {
        const exported = Boolean(fn[1])
        const name = fn[2]
        const kind = /^[A-Z]/.test(name) && (language === 'tsx' || language === 'jsx') ? 'component' : 'function'
        symbols.push({name, kind, line: lineNo, exported})
        if (exported) exports.push(name)
      }
      const cls = line.match(/^\s*(export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/)
      if (cls) {
        symbols.push({name: cls[2], kind: 'class', line: lineNo, exported: Boolean(cls[1])})
        if (cls[1]) exports.push(cls[2])
      }
      const iface = line.match(/^\s*(export\s+)?(interface|type)\s+([A-Za-z_$][\w$]*)/)
      if (iface) {
        symbols.push({name: iface[3], kind: iface[2] as 'interface' | 'type', line: lineNo, exported: Boolean(iface[1])})
        if (iface[1]) exports.push(iface[3])
      }
      const arrow = line.match(/^\s*(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/)
      if (arrow) {
        const exported = Boolean(arrow[1])
        const name = arrow[2]
        const kind = /^[A-Z]/.test(name) && (language === 'tsx' || language === 'jsx') ? 'component' : 'const'
        symbols.push({name, kind, line: lineNo, exported})
        if (exported) exports.push(name)
      }
      // Next.js App Router HTTP method exports
      const nextHandler = line.match(/^\s*export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/)
      if (nextHandler && /\/api\/.*route\.(ts|js)$/.test(filePath)) {
        const routePath = filePath.replace(/^.*\/app/, '').replace(/\/route\.(ts|js)$/, '') || '/'
        routes.push({method: nextHandler[1], path: routePath, line: lineNo})
      }
      // CommonJS exports.foo = ... / module.exports.foo = ...
      const cjsNamed = line.match(/^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/)
      if (cjsNamed && cjsNamed[1] !== 'default') {
        exports.push(cjsNamed[1])
      }
      // Express routes
      const expr = line.match(/\b(?:router|app)\.(get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]/i)
      if (expr) routes.push({method: expr[1].toUpperCase(), path: expr[2], line: lineNo})

      // Database query references
      const sqlSelect = line.match(/\bSELECT\b[^`'"]*?\bFROM\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      const sqlInsert = line.match(/\bINSERT\s+INTO\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      const sqlUpdate = line.match(/\bUPDATE\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)\s+SET\b/i)
      const sqlDelete = line.match(/\bDELETE\s+FROM\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      if (sqlSelect) dbRefs.push({table: sqlSelect[1].toLowerCase(), operation: 'select', line: lineNo})
      else if (sqlInsert) dbRefs.push({table: sqlInsert[1].toLowerCase(), operation: 'insert', line: lineNo})
      else if (sqlUpdate) dbRefs.push({table: sqlUpdate[1].toLowerCase(), operation: 'update', line: lineNo})
      else if (sqlDelete) dbRefs.push({table: sqlDelete[1].toLowerCase(), operation: 'delete', line: lineNo})
      const supaFrom = line.match(/\.from\s*\(\s*['"]([a-zA-Z_][a-zA-Z0-9_]*)['"]\s*\)/)
      if (supaFrom) dbRefs.push({table: supaFrom[1].toLowerCase(), operation: 'unknown', line: lineNo})

      // Calls (bounded identifiers)
      const callMatches = line.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]{2,})\s*\(/g)
      for (const cm of callMatches) {
        const id = cm[1]
        if (!['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'async', 'await', 'new', 'typeof', 'import', 'require', 'describe', 'test', 'expect'].includes(id)) {
          calls.push(id)
        }
      }
    })
    // CommonJS module.exports = { foo, bar: baz } (single-line or multi-line)
    for (const m of content.matchAll(/module\.exports\s*=\s*\{([\s\S]{0,1200}?)\}/g)) {
      const body = m[1].replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
      for (const part of body.split(',')) {
        const cleaned = part.trim()
        if (!cleaned) continue
        const key = cleaned.split(':')[0]?.trim()
        if (key && /^[A-Za-z_$][\w$]*$/.test(key)) {
          exports.push(key)
        }
      }
    }
    const cjsSingle = content.match(/^\s*module\.exports\s*=\s*([A-Za-z_$][\w$]*)\s*;?\s*$/m)
    if (cjsSingle && cjsSingle[1] !== 'module' && cjsSingle[1] !== 'exports') {
      exports.push(cjsSingle[1])
    }
  } else if (language === 'python') {
    let inPyImport = false
    let pyImportModule = ''
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const trimmed = line.trim()
      if (inPyImport) {
        if (trimmed.includes(')')) {
          inPyImport = false
          pyImportModule = ''
        } else {
          const item = trimmed.replace(/,$/, '').split(/\s+as\s+/)[0].trim()
          if (item && !item.startsWith('#') && pyImportModule) {
            imports.push(`${pyImportModule}.${item}`)
          }
        }
        return
      }
      const multiImp = line.match(/^\s*from\s+([A-Za-z0-9_.]+)\s+import\s*\((.*)$/)
      if (multiImp) {
        pyImportModule = multiImp[1]
        imports.push(pyImportModule)
        if (!pyImportModule.startsWith('.')) dependencies.push(pyImportModule.split('.')[0])
        if (!multiImp[2].includes(')')) inPyImport = true
        return
      }
      const imp = line.match(/^\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/)
      if (imp) {
        const target = imp[1] || imp[2]
        imports.push(target)
        if (!target.startsWith('.')) dependencies.push(target.split('.')[0])
      }
      const fn = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
      if (fn) {
        const exported = !fn[1].startsWith('_')
        symbols.push({name: fn[1], kind: 'function', line: lineNo, exported})
        if (exported) exports.push(fn[1])
      }
      const cls = line.match(/^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/)
      if (cls) {
        symbols.push({name: cls[1], kind: 'class', line: lineNo, exported: !cls[1].startsWith('_')})
        if (!cls[1].startsWith('_')) exports.push(cls[1])
      }
      const pyRoute = line.match(/@(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]/i)
      if (pyRoute) routes.push({method: pyRoute[1].toUpperCase(), path: pyRoute[2], line: lineNo})
      const sqlSel = line.match(/\bSELECT\b[^'"]*?\bFROM\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      const sqlIns = line.match(/\bINSERT\s+INTO\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      const sqlUpd = line.match(/\bUPDATE\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)\s+SET\b/i)
      const sqlDel = line.match(/\bDELETE\s+FROM\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      if (sqlSel) dbRefs.push({table: sqlSel[1].toLowerCase(), operation: 'select', line: lineNo})
      else if (sqlIns) dbRefs.push({table: sqlIns[1].toLowerCase(), operation: 'insert', line: lineNo})
      else if (sqlUpd) dbRefs.push({table: sqlUpd[1].toLowerCase(), operation: 'update', line: lineNo})
      else if (sqlDel) dbRefs.push({table: sqlDel[1].toLowerCase(), operation: 'delete', line: lineNo})
    })
  } else if (language === 'go') {
    let inGoImport = false
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const trimmed = line.trim()
      if (/^import\s*\(/.test(trimmed)) {
        inGoImport = !trimmed.includes(')')
        return
      }
      if (inGoImport) {
        if (trimmed.includes(')')) { inGoImport = false; return }
        const gi = trimmed.match(/^(?:[A-Za-z_]\w*\s+)?["`]([^"`]+)["`]/)
        if (gi) {
          imports.push(gi[1])
          if (gi[1].includes('.')) dependencies.push(gi[1].split('/').slice(0, 3).join('/'))
        }
        return
      }
      const singleImp = trimmed.match(/^import\s+(?:[A-Za-z_]\w*\s+)?["`]([^"`]+)["`]/)
      if (singleImp) imports.push(singleImp[1])
      const fn = line.match(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
      if (fn) {
        const exported = /^[A-Z]/.test(fn[1])
        symbols.push({name: fn[1], kind: 'function', line: lineNo, exported})
        if (exported) exports.push(fn[1])
      }
      const tp = line.match(/^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/)
      if (tp) {
        const exported = /^[A-Z]/.test(tp[1])
        symbols.push({name: tp[1], kind: 'type', line: lineNo, exported})
        if (exported) exports.push(tp[1])
      }
      const goRoute = line.match(/\b(?:HandleFunc|GET|POST|PUT|PATCH|DELETE|Handle)\s*\(\s*["']([^"']+)["']/)
      if (goRoute) {
        const m = line.match(/\b(GET|POST|PUT|PATCH|DELETE)\b/)
        routes.push({method: m ? m[1] : 'ANY', path: goRoute[1], line: lineNo})
      }
      const sqlSel = line.match(/\bSELECT\b[^"]*?\bFROM\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      const sqlIns = line.match(/\bINSERT\s+INTO\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      const sqlUpd = line.match(/\bUPDATE\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)\s+SET\b/i)
      const sqlDel = line.match(/\bDELETE\s+FROM\s+(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)/i)
      if (sqlSel) dbRefs.push({table: sqlSel[1].toLowerCase(), operation: 'select', line: lineNo})
      else if (sqlIns) dbRefs.push({table: sqlIns[1].toLowerCase(), operation: 'insert', line: lineNo})
      else if (sqlUpd) dbRefs.push({table: sqlUpd[1].toLowerCase(), operation: 'update', line: lineNo})
      else if (sqlDel) dbRefs.push({table: sqlDel[1].toLowerCase(), operation: 'delete', line: lineNo})
    })
  } else if (language === 'rust') {
    let inRustUse = false
    let rustUseRoot = ''
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const trimmed = line.trim()
      if (inRustUse) {
        if (trimmed.includes('}')) {
          inRustUse = false
          rustUseRoot = ''
        } else if (trimmed && !trimmed.startsWith('//')) {
          const item = trimmed.replace(/,$/, '').trim()
          if (item && rustUseRoot) imports.push(`${rustUseRoot}::${item}`)
        }
        return
      }
      const useMulti = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([A-Za-z0-9_:]+)::\{(.*)$/)
      if (useMulti) {
        rustUseRoot = useMulti[1]
        const root = rustUseRoot.split('::')[0]
        imports.push(rustUseRoot)
        if (root && !['std', 'core', 'alloc', 'crate', 'self', 'super'].includes(root)) {
          dependencies.push(root)
        }
        if (!useMulti[2].includes('}')) inRustUse = true
        return
      }
      const useImp = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([A-Za-z0-9_:{}*, ]+);/)
      if (useImp) {
        const root = useImp[1].trim().split('::')[0]
        imports.push(useImp[1].trim())
        if (root && !['std', 'core', 'alloc', 'crate', 'self', 'super'].includes(root)) {
          dependencies.push(root)
        }
      }
      const fn = line.match(/^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/)
      if (fn) {
        const exported = Boolean(fn[1])
        symbols.push({name: fn[2], kind: 'function', line: lineNo, exported})
        if (exported) exports.push(fn[2])
      }
      const st = line.match(/^\s*(pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/)
      if (st) {
        const exported = Boolean(st[1])
        symbols.push({name: st[3], kind: st[2] === 'trait' ? 'interface' : 'type', line: lineNo, exported})
        if (exported) exports.push(st[3])
      }
      const rsRoute = line.match(/#\[(get|post|put|patch|delete)\s*\(\s*"([^"]+)"/)
      if (rsRoute) routes.push({method: rsRoute[1].toUpperCase(), path: rsRoute[2], line: lineNo})
    })
  } else if (['java', 'kotlin', 'csharp'].includes(language)) {
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const imp = line.match(/^\s*(?:import|using)\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;?/)
      if (imp) imports.push(imp[1])
      const cls = line.match(/^\s*(?:public\s+|internal\s+)?(?:abstract\s+|final\s+|data\s+)?(?:class|interface|record|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/)
      if (cls) {
        const exported = /\bpublic\b/.test(line)
        symbols.push({name: cls[1], kind: 'class', line: lineNo, exported})
        if (exported) exports.push(cls[1])
      } else {
        const method = line.match(
          /^\s*(?:public|private|protected|internal)\s+(?:(?:static|final|abstract|override|virtual|async|synchronized|suspend|fun)\s+)*(?:[\w<>\[\]?,.]+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/
        )
        if (method && !['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'super', 'this'].includes(method[1])) {
          const exported = /\bpublic\b/.test(line)
          symbols.push({name: method[1], kind: 'function', line: lineNo, exported})
          if (exported) exports.push(method[1])
        }
      }
      const mapping = line.match(/@(Get|Post|Put|Patch|Delete)Mapping\s*\(\s*(?:value\s*=\s*)?["']([^"']+)["']/)
      if (mapping) routes.push({method: mapping[1].toUpperCase(), path: mapping[2], line: lineNo})
    })
  } else if (language === 'gomod') {
    for (const line of lines) {
      const m = line.trim().match(/^([A-Za-z0-9._/-]+\.[A-Za-z0-9._/-]+)\s+v[0-9]/)
      if (m) dependencies.push(m[1])
    }
  }

  if (isTestFile(filePath)) {
    testRefs.push(
      ...imports
        .filter(i => i.startsWith('.') || i.startsWith('@/') || i.startsWith('crate::') || i.startsWith('super::'))
        .slice(0, 20)
    )
  } else if (language === 'dockerfile') {
    let hasNonRootUser = false
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const t = line.trim()
      if (!t || t.startsWith('#')) return
      if (/^FROM\s+[^\s]+:latest(?:\s|$)/i.test(t)) {
        addSignal({rule: 'docker-latest-tag', severity: 'medium', category: 'reliability', line: lineNo, summary: 'Dockerfile uses mutable `:latest` base image tag'})
      }
      if (/^USER\s+(?!root\b|0\b)\S+/i.test(t)) {
        hasNonRootUser = true
      }
      if (/^USER\s+(?:root|0)\b/i.test(t)) {
        addSignal({rule: 'docker-root-user', severity: 'high', category: 'security', line: lineNo, summary: 'Container explicitly runs as root user'})
      }
      if (/\b(?:curl|wget)\b.*\|\s*(?:ba)?sh\b/i.test(t)) {
        addSignal({rule: 'docker-curl-pipe-sh', severity: 'high', category: 'security', line: lineNo, summary: 'Piping remote download directly into a shell in Dockerfile'})
      }
      if (/^ENV\s+[A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*[=\s]\s*\S+/i.test(t) && !/\$\{?[A-Z_]/.test(t)) {
        addSignal({rule: 'docker-secret-env', severity: 'high', category: 'security', line: lineNo, summary: 'Possible hardcoded secret baked into Dockerfile ENV layer'})
      }
    })
    if (!hasNonRootUser && lines.some(l => /^FROM\s+/i.test(l.trim()))) {
      addSignal({rule: 'docker-root-user', severity: 'medium', category: 'security', line: 1, summary: 'Dockerfile omits a non-root USER instruction'})
    }
  } else if (language === 'yaml' && /(?:^|\/)\.github\/workflows\/.+\.ya?ml$/i.test(filePath)) {
    let usesPrTarget = false
    let inRunBlock = false
    let runIndent = 0
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const t = line.trim()
      if (!t || t.startsWith('#')) return
      const indent = line.search(/\S/)
      if (inRunBlock && indent <= runIndent && !t.startsWith('-')) {
        inRunBlock = false
      }
      if (/^permissions:\s*write-all\b/i.test(t)) {
        addSignal({rule: 'gha-write-all-perms', severity: 'high', category: 'security', line: lineNo, summary: 'GitHub Actions workflow grants `permissions: write-all`'})
      }
      if (/\bpull_request_target\b/.test(t)) {
        usesPrTarget = true
      }
      if (usesPrTarget && /github\.event\.pull_request\.head\.(?:sha|ref)/.test(t)) {
        addSignal({rule: 'gha-pull-request-target-checkout', severity: 'critical', category: 'security', line: lineNo, summary: 'Checking out untrusted PR head under privileged `pull_request_target`'})
      }
      if (/uses:\s*[\w.-]+\/[\w.-]+@(?:main|master|HEAD)\b/.test(t)) {
        addSignal({rule: 'gha-unpinned-action', severity: 'medium', category: 'security', line: lineNo, summary: 'GitHub Action pinned to mutable branch ref instead of tag or commit SHA'})
      }
      if (/^(?:-\s+)?run:\s*/.test(t)) {
        inRunBlock = t.endsWith('|') || t.endsWith('>') || t.endsWith('|-')
        runIndent = indent
      }
      if ((inRunBlock || /^(?:-\s+)?run:\s*/.test(t)) && /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review|head_commit)\.(?:title|body|message|head\.ref)/.test(t)) {
        addSignal({rule: 'gha-script-injection', severity: 'critical', category: 'security', line: lineNo, summary: 'Untrusted GitHub event text interpolated directly into workflow `run:` shell'})
      }
    })
  } else if (CODE_COMPLEXITY_LANGS.has(language)) {
    // Lightweight multi-language static security & reliability signals (metadata only — never stores raw source code)
    lines.forEach((line, idx) => {
      const lineNo = idx + 1
      const t = line.trim()
      if (/^(\/\/|#|\*)/.test(t)) return
      const isSecretLiteral =
        /(?:api[_-]?key|secret|password|auth[_-]?token)\s*[:=]\s*["'][A-Za-z0-9+/=_-]{16,}["']/i.test(line) &&
        !/example|placeholder|changeme|dummy|test/i.test(line)
      if (isSecretLiteral) {
        addSignal({rule: 'hardcoded-secret', severity: 'high', category: 'security', line: lineNo, summary: 'Possible hardcoded credential or secret literal'})
      }

      if (['typescript', 'tsx', 'javascript', 'jsx', 'python'].includes(language)) {
        const sqlLine = line.replace(/\$\$\{[^}]+\}/g, '$N')
        if (
          /`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{/i.test(sqlLine) ||
          /\b(?:SELECT|INSERT|UPDATE|DELETE)\b.*["']\s*\+\s*\w+/i.test(line) ||
          /f["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{/i.test(line)
        ) {
          addSignal({rule: 'sql-string-interpolation', severity: 'critical', category: 'security', line: lineNo, summary: 'Potential SQL injection via string interpolation/concatenation'})
        }
        if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(line)) {
          addSignal({rule: 'dynamic-code-eval', severity: 'high', category: 'security', line: lineNo, summary: 'Dynamic code execution via eval() or new Function()'})
        }
        if (/dangerouslySetInnerHTML/.test(line)) {
          addSignal({rule: 'xss-inner-html', severity: 'medium', category: 'security', line: lineNo, summary: 'Use of dangerouslySetInnerHTML requires strict sanitization'})
        }
        if (/\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{/.test(line)) {
          addSignal({rule: 'command-injection', severity: 'critical', category: 'security', line: lineNo, summary: 'Shell command constructed with template interpolation'})
        }
        if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(line)) {
          addSignal({rule: 'empty-catch-block', severity: 'low', category: 'reliability', line: lineNo, summary: 'Empty catch block silently swallows errors'})
        }
        if (/createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)|hashlib\.(?:md5|sha1)\s*\(/i.test(line)) {
          addSignal({rule: 'weak-crypto', severity: 'medium', category: 'security', line: lineNo, summary: 'Weak cryptographic hash algorithm (MD5/SHA-1)'})
        }
        if (/rejectUnauthorized\s*:\s*false|\bverify\s*=\s*False\b/.test(line)) {
          addSignal({rule: 'tls-skip-verify', severity: 'high', category: 'security', line: lineNo, summary: 'TLS certificate verification disabled'})
        }
        if (/yaml\.load\s*\(/.test(line) && !/SafeLoader|safe_load/.test(line)) {
          addSignal({rule: 'yaml-unsafe-load', severity: 'high', category: 'security', line: lineNo, summary: 'Unsafe YAML deserialization via yaml.load() without SafeLoader'})
        }
      } else if (language === 'go') {
        if (/fmt\.Sprintf\s*\([^)]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b/i.test(line)) {
          addSignal({rule: 'sql-string-interpolation', severity: 'critical', category: 'security', line: lineNo, summary: 'Potential SQL injection via fmt.Sprintf in Go query'})
        }
        if (/exec\.Command\s*\(\s*["'](?:ba)?sh["']\s*,\s*["']-c["']/.test(line)) {
          addSignal({rule: 'command-injection', severity: 'high', category: 'security', line: lineNo, summary: 'Shell invocation via exec.Command("sh", "-c", ...)'})
        }
        if (/InsecureSkipVerify\s*:\s*true/.test(line)) {
          addSignal({rule: 'tls-skip-verify', severity: 'high', category: 'security', line: lineNo, summary: 'TLS certificate verification disabled (InsecureSkipVerify: true)'})
        }
        if (/["']crypto\/(?:md5|sha1)["']|\b(?:md5|sha1)\.New\s*\(/.test(line)) {
          addSignal({rule: 'weak-crypto', severity: 'medium', category: 'security', line: lineNo, summary: 'Weak cryptographic hash package (md5/sha1)'})
        }
        if (/if\s+err\s*!=\s*nil\s*\{\s*\}/.test(line)) {
          addSignal({rule: 'empty-catch-block', severity: 'low', category: 'reliability', line: lineNo, summary: 'Empty `if err != nil {}` silently discards error'})
        }
      } else if (language === 'rust') {
        if (/format!\s*\(\s*["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{/i.test(line)) {
          addSignal({rule: 'sql-string-interpolation', severity: 'critical', category: 'security', line: lineNo, summary: 'Potential SQL injection via format!() query construction'})
        }
        if (/\bunsafe\s*\{/.test(line)) {
          addSignal({rule: 'unsafe-block', severity: 'medium', category: 'security', line: lineNo, summary: 'Rust `unsafe` block bypasses memory safety guarantees'})
        }
        if (/Command::new\s*\(\s*["'](?:ba)?sh["']/.test(line)) {
          addSignal({rule: 'command-injection', severity: 'high', category: 'security', line: lineNo, summary: 'Shell command spawned via Command::new("sh")'})
        }
        if (/danger_accept_invalid_certs\s*\(\s*true\s*\)/.test(line)) {
          addSignal({rule: 'tls-skip-verify', severity: 'high', category: 'security', line: lineNo, summary: 'TLS certificate verification disabled (danger_accept_invalid_certs)'})
        }
        if (/\b(?:md5|sha1)::|\bSha1::/.test(line)) {
          addSignal({rule: 'weak-crypto', severity: 'medium', category: 'security', line: lineNo, summary: 'Weak cryptographic hash algorithm (MD5/SHA-1)'})
        }
      } else if (language === 'java' || language === 'kotlin') {
        if (/\b(?:SELECT|INSERT|UPDATE|DELETE)\b.*["']\s*\+\s*\w+/i.test(line)) {
          addSignal({rule: 'sql-string-interpolation', severity: 'critical', category: 'security', line: lineNo, summary: 'Potential SQL injection via string concatenation'})
        }
        if (/Runtime\.getRuntime\s*\(\s*\)\.exec\s*\(/.test(line)) {
          addSignal({rule: 'command-injection', severity: 'high', category: 'security', line: lineNo, summary: 'OS command execution via Runtime.getRuntime().exec()'})
        }
        if (/MessageDigest\.getInstance\s*\(\s*["'](?:MD5|SHA-?1)["']/i.test(line)) {
          addSignal({rule: 'weak-crypto', severity: 'medium', category: 'security', line: lineNo, summary: 'Weak cryptographic hash algorithm (MD5/SHA-1)'})
        }
        if (/\bnew\s+ObjectInputStream\s*\(/.test(line)) {
          addSignal({rule: 'insecure-deserialization', severity: 'high', category: 'security', line: lineNo, summary: 'Potentially unsafe Java deserialization via ObjectInputStream'})
        }
        if (/\bDocumentBuilderFactory\.newInstance\s*\(/.test(line)) {
          addSignal({rule: 'xxe-risk', severity: 'medium', category: 'security', line: lineNo, summary: 'Verify XXE protections (disallow-doctype-decl) on DocumentBuilderFactory'})
        }
        if (/\bcatch\s*\([^)]*\)\s*\{\s*\}/.test(line)) {
          addSignal({rule: 'empty-catch-block', severity: 'low', category: 'reliability', line: lineNo, summary: 'Empty catch block silently swallows exception'})
        }
      } else if (language === 'csharp') {
        if (/\$["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{/i.test(line)) {
          addSignal({rule: 'sql-string-interpolation', severity: 'critical', category: 'security', line: lineNo, summary: 'Potential SQL injection via interpolated string query'})
        }
        if (/\bProcess\.Start\s*\(/.test(line)) {
          addSignal({rule: 'command-injection', severity: 'medium', category: 'security', line: lineNo, summary: 'External process execution via Process.Start() requires input validation'})
        }
        if (/\b(?:MD5|SHA1)\.Create\s*\(/.test(line)) {
          addSignal({rule: 'weak-crypto', severity: 'medium', category: 'security', line: lineNo, summary: 'Weak cryptographic hash algorithm (MD5/SHA1)'})
        }
        if (/\bHtml\.Raw\s*\(/.test(line)) {
          addSignal({rule: 'xss-inner-html', severity: 'medium', category: 'security', line: lineNo, summary: 'Unencoded HTML rendering via Html.Raw() requires strict sanitization'})
        }
        if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(line)) {
          addSignal({rule: 'empty-catch-block', severity: 'low', category: 'reliability', line: lineNo, summary: 'Empty catch block silently swallows exception'})
        }
      } else if (language === 'php') {
        if (/\b(?:SELECT|INSERT|UPDATE|DELETE)\b.*(?:\$_(?:GET|POST|REQUEST|COOKIE)|\$\w+)/i.test(line)) {
          addSignal({rule: 'sql-string-interpolation', severity: 'critical', category: 'security', line: lineNo, summary: 'Potential SQL injection via interpolated PHP variable'})
        }
        if (/\beval\s*\(/.test(line)) {
          addSignal({rule: 'dynamic-code-eval', severity: 'critical', category: 'security', line: lineNo, summary: 'Dynamic code execution via PHP eval()'})
        }
        if (/\b(?:shell_exec|passthru|system|proc_open|exec)\s*\(/.test(line)) {
          addSignal({rule: 'command-injection', severity: 'high', category: 'security', line: lineNo, summary: 'Shell command execution in PHP requires strict escaping/allowlisting'})
        }
        if (/\bunserialize\s*\(/.test(line)) {
          addSignal({rule: 'insecure-deserialization', severity: 'high', category: 'security', line: lineNo, summary: 'Unsafe PHP deserialization via unserialize()'})
        }
        if (/\b(?:md5|sha1)\s*\(/.test(line)) {
          addSignal({rule: 'weak-crypto', severity: 'medium', category: 'security', line: lineNo, summary: 'Weak cryptographic hash function (md5/sha1)'})
        }
        if (/\becho\s+.*\$_(?:GET|POST|REQUEST)\b/.test(line)) {
          addSignal({rule: 'xss-inner-html', severity: 'high', category: 'security', line: lineNo, summary: 'Direct unescaped echo of request input risks XSS'})
        }
      }
    })
  }

  // Annotate POST/PUT/PATCH routes with inferred req.body keys so cross-repo
  // contract checks catch request payload mismatches (e.g. planTier vs plan).
  if (routes.length > 0 && ['typescript', 'tsx', 'javascript', 'jsx', 'python'].includes(language)) {
    const sorted = [...routes].sort((a, b) => a.line - b.line)
    for (let i = 0; i < sorted.length; i++) {
      const r = sorted[i]
      if (!['POST', 'PUT', 'PATCH'].includes(r.method.toUpperCase())) continue
      const startIdx = Math.max(0, r.line - 1)
      const nextLine = sorted[i + 1]?.line ?? lines.length + 1
      const endIdx = Math.min(lines.length, Math.min(nextLine - 1, startIdx + 35))
      const bodyText = lines.slice(startIdx, endIdx).join('\n')
      const keys = new Set<string>()
      // Destructuring: const { plan, email = 'x' } = req.body || {}
      for (const m of bodyText.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:req|request|ctx|c)\.body\b|(?:const|let|var)\s*\{([^}]+)\}\s*=\s*await\s+(?:req|request)\.json\s*\(\s*\)/g)) {
        const inner = m[1] || m[2] || ''
        for (const part of inner.split(',')) {
          const id = part.trim().split(/[:=]/)[0]?.trim()
          if (id && /^[A-Za-z_$][\w$]*$/.test(id) && id.length >= 2) keys.add(id)
        }
      }
      // Direct access: req.body.plan / request.body?.email
      for (const m of bodyText.matchAll(/\b(?:req|request)\.body\??\.([A-Za-z_$][\w$]*)\b/g)) {
        if (m[1] && m[1].length >= 2) keys.add(m[1])
      }
      if (keys.size > 0) {
        r.bodyKeys = Array.from(keys).slice(0, 20)
      }
    }
  }

  return {
    filePath,
    blobSha,
    language,
    byteSize: byteSize ?? Buffer.byteLength(content, 'utf8'),
    imports: uniqueCap(imports, 60),
    exports: uniqueCap(exports, 60),
    symbols: symbols.slice(0, 80),
    calls: uniqueCap(calls, 80),
    routes: routes.slice(0, 40),
    dbRefs: dbRefs.slice(0, 40),
    testRefs: uniqueCap(testRefs, 20),
    dependencies: uniqueCap(dependencies, 120),
    complexity: CODE_COMPLEXITY_LANGS.has(language)
      ? estimateComplexity(content)
      : 0,
    lineCount: lines.length,
    ...(securitySignals.length ? {securitySignals} : {})
  }
}

/**
 * Computes direct and transitive reverse dependency edges invalidated when any
 * changed file alters exports or symbols.
 */
export function computeInvalidatedDependents(
  entries: IndexedFileEntry[],
  changedPaths: Set<string>
): string[] {
  if (changedPaths.size === 0) return []
  const invalidated = new Set<string>()
  const frontier: string[] = Array.from(changedPaths)
  const visited = new Set<string>(changedPaths)

  while (frontier.length > 0) {
    const current = frontier.shift()!
    const currentStem = moduleStem(current).toLowerCase()
    for (const entry of entries) {
      if (visited.has(entry.filePath)) continue
      const hit = entry.imports.some(imp => {
        if (!imp.startsWith('.') && !imp.startsWith('@/') && !imp.startsWith('crate::') && !imp.startsWith('super::')) {
          return false
        }
        const normImp = normalizeImportStem(imp, entry.language)
        return normImp && (currentStem.endsWith(normImp) || normImp.endsWith(currentStem))
      })
      if (hit) {
        visited.add(entry.filePath)
        invalidated.add(entry.filePath)
        frontier.push(entry.filePath)
      }
    }
  }
  return Array.from(invalidated).sort()
}

/**
 * Builds or incrementally refreshes the revision-pinned index for an authorized repository.
 */
export async function indexRepository(
  ctx: AuthorizedRepoContext,
  options?: {forceFull?: boolean; maxFiles?: number; updateState?: boolean}
): Promise<RepositoryIndexResult> {
  const maxFiles = Math.min(options?.maxFiles ?? MAX_INDEX_FILES, MAX_INDEX_FILES)
  const {data: treeResp} = await ctx.api.git.getTree({
    owner: ctx.owner,
    repo: ctx.repo,
    tree_sha: ctx.commitSha,
    recursive: 'true'
  })

  const rawTree: Array<{path?: string; mode?: string; type?: string; sha?: string; size?: number}> =
    Array.isArray(treeResp?.tree) ? treeResp.tree : []
  const excludedPaths: string[] = []
  const candidates: Array<{path: string; sha: string; size: number}> = []

  for (const item of rawTree) {
    if (item.type !== 'blob' || !item.path || !item.sha) continue
    if (!['100644', '100755'].includes(item.mode || '')) continue
    if (shouldSkipPath(item.path, ctx.config)) {
      if (excludedPaths.length < 100) excludedPaths.push(item.path)
      continue
    }
    if (!detectLanguage(item.path)) continue
    if ((item.size ?? 0) > MAX_FILE_BYTES) {
      if (excludedPaths.length < 100) excludedPaths.push(item.path)
      continue
    }
    candidates.push({path: item.path, sha: item.sha, size: Number(item.size ?? 0)})
  }

  const truncated = Boolean(treeResp?.truncated) || candidates.length > maxFiles
  const selected = candidates.slice(0, maxFiles)

  // Load cached blob metadata for incremental reuse within the exact same tenant
  const cachedByBlob = new Map<string, IndexedFileEntry>()
  if (!options?.forceFull && selected.length > 0) {
    const shas = Array.from(new Set(selected.map(s => s.sha)))
    const {rows} = await db.query(
      `SELECT file_path, blob_sha, language, byte_size, imports, exports, symbols, calls, routes, db_refs, test_refs, dependencies, complexity, line_count
       FROM public.repo_index_entries
       WHERE installation_id = $1 AND repository_id = $2 AND blob_sha = ANY($3::text[])`,
      [ctx.installationId, ctx.repositoryId, shas]
    )
    for (const r of rows) {
      cachedByBlob.set(r.blob_sha, {
        filePath: r.file_path,
        blobSha: r.blob_sha,
        language: r.language,
        byteSize: Number(r.byte_size),
        imports: Array.isArray(r.imports) ? r.imports : [],
        exports: Array.isArray(r.exports) ? r.exports : [],
        symbols: Array.isArray(r.symbols) ? r.symbols : [],
        calls: Array.isArray(r.calls) ? r.calls : [],
        routes: Array.isArray(r.routes) ? r.routes : [],
        dbRefs: Array.isArray(r.db_refs) ? r.db_refs : [],
        testRefs: Array.isArray(r.test_refs) ? r.test_refs : [],
        dependencies: Array.isArray(r.dependencies) ? r.dependencies : [],
        complexity: Number(r.complexity),
        lineCount: Number(r.line_count)
      })
    }
  }

  const entries: IndexedFileEntry[] = []
  const changedPaths = new Set<string>()
  let reusedCount = 0
  let indexedCount = 0
  const toFetch: typeof selected = []

  for (const item of selected) {
    const cached = cachedByBlob.get(item.sha)
    if (cached) {
      entries.push({...cached, filePath: item.path, blobSha: item.sha})
      reusedCount++
      continue
    }
    toFetch.push(item)
  }

  // Fetch uncached blobs in bounded parallel batches (8x faster than serial loop)
  const BLOB_CONCURRENCY = 8
  for (let i = 0; i < toFetch.length; i += BLOB_CONCURRENCY) {
    const chunk = toFetch.slice(i, i + BLOB_CONCURRENCY)
    const fetched = await Promise.all(
      chunk.map(async item => {
        const blob = await ctx.api.git.getBlob({owner: ctx.owner, repo: ctx.repo, file_sha: item.sha})
        if (blob?.data?.encoding !== 'base64') return null
        const content = Buffer.from(blob.data.content, 'base64').toString('utf8')
        return {item, meta: extractFileMetadata(item.path, item.sha, content, item.size)}
      })
    )
    for (const res of fetched) {
      if (!res) continue
      entries.push(res.meta)
      changedPaths.add(res.item.path)
      indexedCount++
    }
  }

  const invalidatedDependents = computeInvalidatedDependents(entries, changedPaths)

  // Bulk-persist index entries in chunks of 50 (metadata only; never raw source)
  const DB_CHUNK_SIZE = 50
  for (let i = 0; i < entries.length; i += DB_CHUNK_SIZE) {
    const chunk = entries.slice(i, i + DB_CHUNK_SIZE)
    const values: any[] = []
    const placeholders = chunk.map((e, rowIdx) => {
      const base = rowIdx * 18
      values.push(
        ctx.githubId,
        ctx.installationId,
        ctx.repositoryId,
        ctx.commitSha,
        e.filePath,
        e.blobSha,
        e.language,
        e.byteSize,
        JSON.stringify(e.imports),
        JSON.stringify(e.exports),
        JSON.stringify(e.symbols),
        JSON.stringify(e.calls),
        JSON.stringify(e.routes),
        JSON.stringify(e.dbRefs),
        JSON.stringify(e.testRefs),
        JSON.stringify(e.dependencies),
        e.complexity,
        e.lineCount
      )
      return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9}::jsonb,$${base + 10}::jsonb,$${base + 11}::jsonb,$${base + 12}::jsonb,$${base + 13}::jsonb,$${base + 14}::jsonb,$${base + 15}::jsonb,$${base + 16}::jsonb,$${base + 17},$${base + 18},now())`
    })
    await db.query(
      `INSERT INTO public.repo_index_entries(
         github_id, installation_id, repository_id, commit_sha, file_path, blob_sha,
         language, byte_size, imports, exports, symbols, calls, routes, db_refs, test_refs,
         dependencies, complexity, line_count, indexed_at
       ) VALUES ${placeholders.join(',')}
       ON CONFLICT (installation_id, repository_id, commit_sha, file_path)
       DO UPDATE SET
         blob_sha = EXCLUDED.blob_sha,
         language = EXCLUDED.language,
         byte_size = EXCLUDED.byte_size,
         imports = EXCLUDED.imports,
         exports = EXCLUDED.exports,
         symbols = EXCLUDED.symbols,
         calls = EXCLUDED.calls,
         routes = EXCLUDED.routes,
         db_refs = EXCLUDED.db_refs,
         test_refs = EXCLUDED.test_refs,
         dependencies = EXCLUDED.dependencies,
         complexity = EXCLUDED.complexity,
         line_count = EXCLUDED.line_count,
         indexed_at = now()`,
      values
    )
  }

  const symbolCount = entries.reduce((sum, e) => sum + e.symbols.length, 0)
  if (options?.updateState !== false) {
    await db.query(
      `INSERT INTO public.repo_index_state(
         installation_id, repository_id, github_id, repo_full_name, default_branch,
         commit_sha, file_count, symbol_count, truncated, index_version, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())
       ON CONFLICT (installation_id, repository_id)
       DO UPDATE SET
         github_id = EXCLUDED.github_id,
         repo_full_name = EXCLUDED.repo_full_name,
         default_branch = EXCLUDED.default_branch,
         commit_sha = EXCLUDED.commit_sha,
         file_count = EXCLUDED.file_count,
         symbol_count = EXCLUDED.symbol_count,
         truncated = EXCLUDED.truncated,
         index_version = EXCLUDED.index_version,
         updated_at = now()`,
      [
        ctx.installationId,
        ctx.repositoryId,
        ctx.githubId,
        ctx.repoFullName,
        ctx.defaultBranch,
        ctx.commitSha,
        entries.length,
        symbolCount,
        truncated,
        INDEX_VERSION
      ]
    )
  }

  return {
    installationId: ctx.installationId,
    repositoryId: ctx.repositoryId,
    repoFullName: ctx.repoFullName,
    commitSha: ctx.commitSha,
    entries,
    reusedCount,
    indexedCount,
    excludedPaths,
    truncated,
    invalidatedDependents
  }
}

export async function getStoredIndexEntries(
  installationId: number,
  repositoryId: number,
  commitSha?: string
): Promise<{commitSha: string | null; entries: IndexedFileEntry[]; state: any | null}> {
  const stateRes = await db.query(
    `SELECT * FROM public.repo_index_state WHERE installation_id = $1 AND repository_id = $2`,
    [installationId, repositoryId]
  )
  const state = stateRes.rows[0] ?? null
  const sha = commitSha || state?.commit_sha
  if (!sha) return {commitSha: null, entries: [], state}

  const {rows} = await db.query(
    `SELECT file_path, blob_sha, language, byte_size, imports, exports, symbols, calls, routes, db_refs, test_refs, dependencies, complexity, line_count
     FROM public.repo_index_entries
     WHERE installation_id = $1 AND repository_id = $2 AND commit_sha = $3
     ORDER BY file_path ASC`,
    [installationId, repositoryId, sha]
  )
  return {
    commitSha: sha,
    state,
    entries: rows.map(r => ({
      filePath: r.file_path,
      blobSha: r.blob_sha,
      language: r.language,
      byteSize: Number(r.byte_size),
      imports: r.imports ?? [],
      exports: r.exports ?? [],
      symbols: r.symbols ?? [],
      calls: r.calls ?? [],
      routes: r.routes ?? [],
      dbRefs: r.db_refs ?? [],
      testRefs: r.test_refs ?? [],
      dependencies: r.dependencies ?? [],
      complexity: Number(r.complexity),
      lineCount: Number(r.line_count)
    }))
  }
}

/**
 * Deletes all stored index artifacts for a repository (on deselection/removal/retention).
 */
export async function purgeRepositoryIndex(installationId: number, repositoryId: number): Promise<void> {
  await db.query(
    `DELETE FROM public.repo_index_entries WHERE installation_id = $1 AND repository_id = $2`,
    [installationId, repositoryId]
  )
  await db.query(
    `DELETE FROM public.repo_index_state WHERE installation_id = $1 AND repository_id = $2`,
    [installationId, repositoryId]
  )
}
