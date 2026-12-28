/**
 * Hybrid syntax-family language profiles for safe, language-agnostic diff
 * parsing, comment stripping, boundary splitting, and cross-file indexing.
 *
 * Design:
 * - 60+ popular languages & config formats map in O(1) to 8 tiny declarative
 *   syntax-family profiles.
 * - Unknown extensions map to the `universal` profile, which NEVER strips
 *   comments aggressively and splits purely on structural indentation, blank
 *   lines, and balanced delimiters.
 */

export type LanguageProfileId =
  | 'js_ts'
  | 'c_like'
  | 'c_like_nested'
  | 'php'
  | 'rust_like'
  | 'hash'
  | 'nim'
  | 'sql'
  | 'markup'
  | 'lisp'
  | 'dash'
  | 'matlab'
  | 'css_only'
  | 'universal'

export interface LanguageProfile {
  readonly id: LanguageProfileId
  /** Single-line comment starters (e.g. ['//'], ['#'], ['--'], [';']). */
  readonly lineComments: readonly string[]
  /** Optional block comment delimiters and whether nesting is supported. */
  readonly blockComment: {
    readonly open: string
    readonly close: string
    readonly nested: boolean
  } | null
  /** False for unknown languages: never strip comments or risk dropping code. */
  readonly safeToStripComments: boolean
  /** Carry backtick strings across lines (JS/TS templates, Go raw strings). */
  readonly supportsBacktick: boolean
  /** Attempt conservative regex literal skipping so `/a'b/` or `/https?:\/\//` don't break scans. */
  readonly supportsRegexLiterals: boolean
  /** Carry Python/Java triple-quoted strings (`"""` / `'''`) across lines. */
  readonly supportsTripleQuotes: boolean
  /** Carry PostgreSQL dollar-quoted strings (`$$...$$` or `$tag$...$tag$`) across lines. */
  readonly supportsDollarQuote: boolean
  /** Distinguish Rust lifetime annotations (`'a`, `'static`) from char literals (`'x'`). */
  readonly supportsLifetimes: boolean
  /** Carry Rust raw hash strings (`r#"..."#`) across lines. */
  readonly supportsRawHashStrings: boolean
  /** Carry C++ raw string literals (`R"delim( ... )delim"`) across lines. */
  readonly supportsCppRawString?: boolean
  /** Carry PHP heredoc/nowdoc (`<<<TAG ... TAG;`) across lines. */
  readonly supportsPhpHeredoc?: boolean
  /** Carry C# verbatim strings (`@"..."` with `""` escapes) across lines. */
  readonly supportsVerbatimAtString?: boolean
  /** SQL-style doubled single-quote escaping (`'it''s'`). */
  readonly doubledSingleQuoteEscape: boolean
  /** Whether single-line comments like `#` or `--` may be stripped even when standalone or inline. */
  readonly supportsSingleQuoteStrings: boolean
  /** Prefixes treated as leading comments/annotations attached to the next declaration. */
  readonly commentPrefixes: readonly string[]
  /** Whether this family typically uses `{}` braces for top-level block scope. */
  readonly braceScoped: boolean
}

export const LANGUAGE_PROFILES: Record<LanguageProfileId, LanguageProfile> = {
  js_ts: {
    id: 'js_ts',
    lineComments: ['//'],
    blockComment: { open: '/*', close: '*/', nested: false },
    safeToStripComments: true,
    supportsBacktick: true,
    supportsRegexLiterals: true,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['//', '/*', '*', '*/', '@'],
    braceScoped: true,
  },
  css_only: {
    id: 'css_only',
    lineComments: [],
    blockComment: { open: '/*', close: '*/', nested: false },
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['/*', '*', '*/', '@'],
    braceScoped: true,
  },
  c_like: {
    id: 'c_like',
    lineComments: ['//'],
    blockComment: { open: '/*', close: '*/', nested: false },
    safeToStripComments: true,
    supportsBacktick: true, // Go raw strings, Solidity/Zig safe (backticks only start when unquoted)
    supportsRegexLiterals: false,
    supportsTripleQuotes: true, // Java/Kotlin/Scala/C#11 text blocks
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    supportsCppRawString: true,
    supportsVerbatimAtString: true,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['//', '/*', '*', '*/', '///', '@', '['],
    braceScoped: true,
  },
  c_like_nested: {
    id: 'c_like_nested',
    lineComments: ['//'],
    blockComment: { open: '/*', close: '*/', nested: true },
    safeToStripComments: true,
    supportsBacktick: true,
    supportsRegexLiterals: false,
    supportsTripleQuotes: true,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['//', '/*', '*', '*/', '///', '@', '['],
    braceScoped: true,
  },
  php: {
    id: 'php',
    lineComments: ['//', '#'],
    blockComment: { open: '/*', close: '*/', nested: false },
    safeToStripComments: true,
    supportsBacktick: true,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    supportsPhpHeredoc: true,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['//', '/*', '*', '*/', '///', '#', '#['],
    braceScoped: true,
  },
  rust_like: {
    id: 'rust_like',
    lineComments: ['//'],
    blockComment: { open: '/*', close: '*/', nested: true },
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: true,
    supportsRawHashStrings: true,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['//', '///', '//!', '/*', '*', '*/', '#['],
    braceScoped: true,
  },
  hash: {
    id: 'hash',
    lineComments: ['#'],
    blockComment: null,
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: true, // Python/Elixir/Ruby-safe triple quotes
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['#', '@', '"""', "'''"],
    braceScoped: false,
  },
  nim: {
    id: 'nim',
    lineComments: ['#'],
    blockComment: { open: '#[', close: ']#', nested: true },
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: true,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['#', '#[', ']#'],
    braceScoped: false,
  },
  matlab: {
    id: 'matlab',
    lineComments: ['%'],
    blockComment: null,
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: true,
    supportsSingleQuoteStrings: false, // `'` is matrix transpose operator in MATLAB
    commentPrefixes: ['%'],
    braceScoped: false,
  },
  sql: {
    id: 'sql',
    lineComments: ['--'],
    blockComment: { open: '/*', close: '*/', nested: false },
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: true,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: true,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['--', '/*', '*', '*/'],
    braceScoped: false,
  },
  markup: {
    id: 'markup',
    lineComments: [],
    blockComment: { open: '<!--', close: '-->', nested: false },
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['<!--', '-->'],
    braceScoped: false,
  },
  lisp: {
    id: 'lisp',
    lineComments: [';'],
    blockComment: null,
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: false, // `'` is quote syntax in Lisp
    commentPrefixes: [';'],
    braceScoped: false,
  },
  dash: {
    id: 'dash',
    lineComments: ['--'],
    blockComment: null,
    safeToStripComments: true,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['--'],
    braceScoped: false,
  },
  universal: {
    id: 'universal',
    lineComments: [],
    blockComment: null,
    safeToStripComments: false,
    supportsBacktick: false,
    supportsRegexLiterals: false,
    supportsTripleQuotes: false,
    supportsDollarQuote: false,
    supportsLifetimes: false,
    supportsRawHashStrings: false,
    doubledSingleQuoteEscape: false,
    supportsSingleQuoteStrings: true,
    commentPrefixes: ['//', '#', '--', ';', '%', '/*', '*', '*/', '<!--', '@', '#['],
    braceScoped: false,
  },
}

const EXT_TO_PROFILE: Record<string, LanguageProfileId> = {
  // js_ts
  '.ts': 'js_ts',
  '.tsx': 'js_ts',
  '.mts': 'js_ts',
  '.cts': 'js_ts',
  '.js': 'js_ts',
  '.jsx': 'js_ts',
  '.mjs': 'js_ts',
  '.cjs': 'js_ts',
  '.jsonc': 'js_ts',
  '.json5': 'js_ts',
  '.scss': 'js_ts',
  '.sass': 'js_ts',
  '.less': 'js_ts',

  // css_only
  '.css': 'css_only',

  // c_like
  '.go': 'c_like',
  '.java': 'c_like',
  '.kt': 'c_like_nested',
  '.kts': 'c_like_nested',
  '.scala': 'c_like_nested',
  '.cs': 'c_like',
  '.c': 'c_like',
  '.cc': 'c_like',
  '.cpp': 'c_like',
  '.cxx': 'c_like',
  '.h': 'c_like',
  '.hh': 'c_like',
  '.hpp': 'c_like',
  '.hxx': 'c_like',
  '.m': 'c_like',
  '.mm': 'c_like',
  '.swift': 'c_like_nested',
  '.dart': 'c_like',
  '.php': 'php',
  '.zig': 'c_like',
  '.odin': 'c_like',
  '.v': 'c_like',
  '.sol': 'c_like',
  '.move': 'c_like',
  '.cairo': 'c_like',
  '.proto': 'c_like',
  '.groovy': 'c_like',
  '.gradle': 'c_like',
  '.glsl': 'c_like',
  '.wgsl': 'c_like',
  '.hlsl': 'c_like',
  '.hx': 'c_like',
  '.d': 'c_like_nested',
  '.sv': 'c_like',

  // rust_like
  '.rs': 'rust_like',

  // hash
  '.py': 'hash',
  '.pyi': 'hash',
  '.pyx': 'hash',
  '.rb': 'hash',
  '.rake': 'hash',
  '.gemspec': 'hash',
  '.sh': 'hash',
  '.bash': 'hash',
  '.zsh': 'hash',
  '.fish': 'hash',
  '.yml': 'hash',
  '.yaml': 'hash',
  '.toml': 'hash',
  '.ini': 'hash',
  '.cfg': 'hash',
  '.conf': 'hash',
  '.tf': 'hash',
  '.tfvars': 'hash',
  '.hcl': 'hash',
  '.nix': 'hash',
  '.ex': 'hash',
  '.exs': 'hash',
  '.r': 'hash',
  '.pl': 'hash',
  '.pm': 'hash',
  '.jl': 'hash',
  '.nim': 'nim',
  '.cr': 'hash',
  '.graphql': 'hash',
  '.gql': 'hash',
  '.prisma': 'hash',
  '.cmake': 'hash',

  // sql
  '.sql': 'sql',
  '.psql': 'sql',
  '.plsql': 'sql',
  '.pgsql': 'sql',
  '.tsql': 'sql',

  // markup
  '.html': 'markup',
  '.htm': 'markup',
  '.xml': 'markup',
  '.xhtml': 'markup',
  '.vue': 'markup',
  '.svelte': 'markup',
  '.astro': 'markup',
  '.md': 'markup',
  '.mdx': 'markup',
  '.hbs': 'markup',
  '.ejs': 'markup',
  '.twig': 'markup',
  '.jinja': 'markup',
  '.j2': 'markup',

  // lisp
  '.clj': 'lisp',
  '.cljs': 'lisp',
  '.cljc': 'lisp',
  '.edn': 'lisp',
  '.lisp': 'lisp',
  '.el': 'lisp',
  '.scm': 'lisp',
  '.rkt': 'lisp',

  // dash
  '.lua': 'dash',
  '.hs': 'dash',
  '.lhs': 'dash',
  '.elm': 'dash',
  '.purs': 'dash',
  '.ada': 'dash',
  '.vhdl': 'dash',
}

const BASENAME_TO_PROFILE: Record<string, LanguageProfileId> = {
  dockerfile: 'hash',
  makefile: 'hash',
  gnumakefile: 'hash',
  justfile: 'hash',
  gemfile: 'hash',
  rakefile: 'hash',
  vagrantfile: 'hash',
  procfile: 'hash',
  'cmakelists.txt': 'hash',
  '.gitignore': 'hash',
  '.dockerignore': 'hash',
  '.editorconfig': 'hash',
  'tsconfig.json': 'js_ts',
  'jsconfig.json': 'js_ts',
}

/**
 * Resolve a file path to its declarative syntax-family profile in O(1).
 * Unknown extensions safely return `universal` (zero unsafe comment stripping).
 * When `filename` is omitted (legacy callers), returns `js_ts` for backward compatibility.
 */
export function getLanguageProfile(filename?: string | null): LanguageProfile {
  if (filename == null || filename.trim() === '') {
    return LANGUAGE_PROFILES.js_ts
  }

  const norm = filename.replace(/\\/g, '/').toLowerCase()
  const base = norm.split('/').pop() || norm

  if (BASENAME_TO_PROFILE[base]) {
    return LANGUAGE_PROFILES[BASENAME_TO_PROFILE[base]]
  }
  if (base.startsWith('dockerfile.')) {
    return LANGUAGE_PROFILES.hash
  }

  const dotIdx = base.lastIndexOf('.')
  if (dotIdx !== -1) {
    const ext = base.slice(dotIdx)
    const id = EXT_TO_PROFILE[ext]
    if (id) return LANGUAGE_PROFILES[id]
  }

  return LANGUAGE_PROFILES.universal
}

/**
 * Disambiguate colliding extensions (currently `.m`: Objective-C vs MATLAB)
 * using a fast, cheap sample of diff/file lines.
 */
export function refineLanguageProfile(
  profile: LanguageProfile,
  filename: string | null | undefined,
  sampleLines: readonly string[]
): LanguageProfile {
  if (!filename) return profile
  const lower = filename.trim().toLowerCase()
  if (lower.endsWith('.m') && profile.id === 'c_like') {
    let sawPercentComment = false
    let sawObjC = false
    let sawMatlabFn = false
    const limit = Math.min(sampleLines.length, 40)
    for (let i = 0; i < limit; i++) {
      const t = sampleLines[i].replace(/^[+-]/, '').trim()
      if (!t) continue
      if (t.startsWith('%')) sawPercentComment = true
      if (/@(?:interface|implementation|protocol|property|synthesize)\b|^#import\b/.test(t)) {
        sawObjC = true
      }
      if (/^function\b/.test(t) && t.includes('=')) sawMatlabFn = true
    }
    if ((sawPercentComment || sawMatlabFn) && !sawObjC) {
      return LANGUAGE_PROFILES.matlab
    }
  }
  return profile
}

/**
 * Return true when an apostrophe at `idx` in `line` is a Rust lifetime token
 * (e.g. `'a`, `'static`, `'_`) rather than the start of a character literal (`'x'`, `'\n'`).
 */
export function isRustLifetimeAt(line: string, idx: number): boolean {
  if (line[idx] !== "'") return false
  const next = line[idx + 1]
  if (!next || !/[A-Za-z_]/.test(next)) return false
  // Single-char literal like 'a' has closing quote right at idx + 2
  if (line[idx + 2] === "'") return false
  return true
}

/**
 * Return true when `/` at `idx` in `line` is likely the start of a JS/TS regex
 * literal (rather than division). Conservative: prefers false negatives over
 * misclassifying division `a / b / c`.
 */
export function isLikelyRegexStart(line: string, idx: number): boolean {
  if (line[idx] !== '/') return false
  const next = line[idx + 1]
  if (!next || next === '/' || next === '*' || next === ' ') return false

  let j = idx - 1
  while (j >= 0 && (line[j] === ' ' || line[j] === '\t')) j--
  if (j < 0) return true

  const prev = line[j]
  if ('=([{,;:!&|?~^+-*%<>'.includes(prev)) return true

  // Keyword immediately preceding `/`
  const prefix = line.slice(0, j + 1)
  if (/\b(?:return|throw|case|in|of|typeof|void|delete|yield|await|new|do|else)$/.test(prefix)) {
    return true
  }
  return false
}
