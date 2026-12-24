"use strict";
/**
 * PRIX Agent Read-Only Investigation Tools
 *
 * Provides bounded, read-only codebase inspection tools for Tier 2
 * agentic verification via OpenRouter tool calling.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PRIX_AGENT_TOOLS = exports.MAX_SYMBOL_HITS = exports.MAX_TOOL_OUTPUT_CHARS = exports.MAX_SLICE_LINES = void 0;
exports.sliceFileContent = sliceFileContent;
exports.extractExportsAndTypes = extractExportsAndTypes;
exports.candidateTestPaths = candidateTestPaths;
exports.createAgentToolExecutor = createAgentToolExecutor;
exports.createOctokitToolBackend = createOctokitToolBackend;
exports.MAX_SLICE_LINES = 120;
exports.MAX_TOOL_OUTPUT_CHARS = 4000;
exports.MAX_SYMBOL_HITS = 15;
exports.PRIX_AGENT_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'get_file_slice',
            description: 'Read a line range from a repository file (clamped to 120 lines) to inspect surrounding context, types, or error handling.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Repository-relative file path' },
                    startLine: { type: 'integer', minimum: 1, description: '1-indexed start line' },
                    endLine: { type: 'integer', minimum: 1, description: '1-indexed end line' }
                },
                required: ['path', 'startLine', 'endLine'],
                additionalProperties: false
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'find_symbol_references',
            description: 'Search for callers, imports, or usages of a symbol across the repository (max 15 hits).',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Function, class, type, or constant name' },
                    glob: { type: 'string', description: 'Optional file path filter (e.g. "*.ts")' }
                },
                required: ['symbol'],
                additionalProperties: false
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_file_exports_or_types',
            description: 'Extract exported functions, classes, interfaces, and types from a file without reading the full implementation.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Repository-relative file path' }
                },
                required: ['path'],
                additionalProperties: false
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_related_tests',
            description: 'Find related unit/integration test files for a changed source file and return their matching paths.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Repository-relative source file path' }
                },
                required: ['path'],
                additionalProperties: false
            }
        }
    }
];
function clampOutput(text, maxChars = exports.MAX_TOOL_OUTPUT_CHARS) {
    if (text.length <= maxChars)
        return text;
    return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}
/**
 * Clamp and format a line slice from raw file contents.
 */
function sliceFileContent(path, content, startLine, endLine) {
    const lines = content.split(/\r?\n/);
    const safeStart = Math.max(1, Math.min(startLine, lines.length));
    const requestedEnd = Math.max(safeStart, endLine);
    const clampedEnd = Math.min(lines.length, safeStart + exports.MAX_SLICE_LINES - 1, requestedEnd);
    const numbered = lines
        .slice(safeStart - 1, clampedEnd)
        .map((line, idx) => `${safeStart + idx}: ${line}`)
        .join('\n');
    return {
        path,
        startLine: safeStart,
        endLine: clampedEnd,
        content: numbered,
        truncated: requestedEnd > clampedEnd
    };
}
/**
 * Extract lightweight exported declarations/signatures using regex heuristics
 * (fast, zero native deps, works across TS/JS/Python/Go/Rust).
 */
function extractExportsAndTypes(content) {
    const lines = content.split(/\r?\n/);
    const pattern = /^(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum|let)\s+|def\s+[a-zA-Z]|class\s+[a-zA-Z]|pub\s+(?:fn|struct|enum|trait|type)\s+|func\s+[A-Z])/;
    const matches = [];
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (pattern.test(trimmed)) {
            matches.push(`${i + 1}: ${trimmed.slice(0, 140)}`);
            if (matches.length >= 60)
                break;
        }
    }
    return matches;
}
/**
 * Suggest candidate test file paths for a given source path.
 */
function candidateTestPaths(sourcePath) {
    const normalized = sourcePath.replace(/\\/g, '/');
    const match = normalized.match(/^(.*\/)?([^/]+?)(\.[^./]+)$/);
    if (!match)
        return [];
    const dir = match[1] || '';
    const base = match[2];
    const ext = match[3];
    return [
        `${dir}${base}.test${ext}`,
        `${dir}${base}.spec${ext}`,
        `${dir}__tests__/${base}.test${ext}`,
        `${dir}__tests__/${base}.spec${ext}`,
        `${dir}test_${base}${ext}`,
        `tests/${base}.test${ext}`,
        `tests/test_${base}${ext}`
    ];
}
/**
 * Build a tool executor bound to a repository backend (Octokit, local FS, or mock).
 */
function createAgentToolExecutor(backend) {
    return async (name, args) => {
        switch (name) {
            case 'get_file_slice': {
                const path = String(args.path || '').trim();
                const startLine = Number(args.startLine || 1);
                const endLine = Number(args.endLine || startLine + 40);
                if (!path)
                    return 'Error: missing path';
                const content = await backend.readFile(path);
                if (content === null)
                    return `File not found: ${path}`;
                const slice = sliceFileContent(path, content, startLine, endLine);
                const note = slice.truncated ? '\n[Note: slice clamped to 120 lines]' : '';
                return clampOutput(`${slice.path}:${slice.startLine}-${slice.endLine}\n${slice.content}${note}`);
            }
            case 'find_symbol_references': {
                const symbol = String(args.symbol || '').trim();
                const glob = args.glob ? String(args.glob).trim() : undefined;
                if (!symbol || symbol.length < 2)
                    return 'Error: symbol must be at least 2 characters';
                const hits = await backend.searchSymbol(symbol, glob);
                if (hits.length === 0)
                    return `No references found for "${symbol}".`;
                const formatted = hits
                    .slice(0, exports.MAX_SYMBOL_HITS)
                    .map(h => `${h.path}:${h.line}: ${h.snippet.trim().slice(0, 140)}`)
                    .join('\n');
                return clampOutput(`Found ${hits.length} reference(s) for "${symbol}" (showing up to ${exports.MAX_SYMBOL_HITS}):\n${formatted}`);
            }
            case 'get_file_exports_or_types': {
                const path = String(args.path || '').trim();
                if (!path)
                    return 'Error: missing path';
                const content = await backend.readFile(path);
                if (content === null)
                    return `File not found: ${path}`;
                const exports = extractExportsAndTypes(content);
                if (exports.length === 0)
                    return `No top-level exports/declarations detected in ${path}.`;
                return clampOutput(`Exports/declarations in ${path}:\n${exports.join('\n')}`);
            }
            case 'get_related_tests': {
                const path = String(args.path || '').trim();
                if (!path)
                    return 'Error: missing path';
                const candidates = candidateTestPaths(path);
                const found = [];
                for (const candidate of candidates) {
                    const exists = await backend.readFile(candidate);
                    if (exists !== null) {
                        found.push(candidate);
                    }
                }
                if (found.length === 0)
                    return `No matching test file found for ${path}.`;
                return `Related test file(s) for ${path}:\n${found.join('\n')}`;
            }
            default:
                return `Unknown tool: ${name}`;
        }
    };
}
/**
 * Lightweight Octokit-backed AgentToolBackend using an in-memory cache.
 */
function createOctokitToolBackend(octokit, owner, repo, ref) {
    const fileCache = new Map();
    return {
        async readFile(path) {
            const normalized = path.replace(/^\/+/, '');
            if (fileCache.has(normalized))
                return fileCache.get(normalized);
            try {
                const res = await octokit.repos.getContent({
                    owner,
                    repo,
                    path: normalized,
                    ref
                });
                if (res?.data && 'content' in res.data && typeof res.data.content === 'string') {
                    const decoded = Buffer.from(res.data.content, 'base64').toString('utf8');
                    fileCache.set(normalized, decoded);
                    return decoded;
                }
                fileCache.set(normalized, null);
                return null;
            }
            catch {
                fileCache.set(normalized, null);
                return null;
            }
        },
        async searchSymbol(symbol, glob) {
            try {
                const cleanSymbol = symbol.replace(/["\\]/g, '');
                const extFilter = glob?.startsWith('*.') ? ` extension:${glob.slice(2)}` : '';
                const q = `"${cleanSymbol}" repo:${owner}/${repo}${extFilter}`;
                const res = await octokit.search.code({
                    q,
                    per_page: exports.MAX_SYMBOL_HITS
                });
                const items = res?.data?.items || [];
                return items.map((item) => ({
                    path: item.path,
                    line: 1,
                    snippet: item.name || item.path
                }));
            }
            catch {
                return [];
            }
        }
    };
}
//# sourceMappingURL=tools.js.map