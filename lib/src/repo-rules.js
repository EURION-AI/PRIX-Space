"use strict";
/**
 * PRIX Repo Rules Loader & Blast Radius Summary
 *
 * Auto-discovers `.prix.yml`, `AGENTS.md`, `CLAUDE.md`, and `.cursorrules`
 * from the target repository (with TTL cache + token cap) so PRIX respects
 * team conventions with zero setup.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.REPO_RULE_FILES = void 0;
exports.clearRepoRulesCache = clearRepoRulesCache;
exports.buildRepoRulesText = buildRepoRulesText;
exports.loadRepoRules = loadRepoRules;
exports.extractChangedExportSymbols = extractChangedExportSymbols;
exports.computeBlastRadius = computeBlastRadius;
exports.REPO_RULE_FILES = [
    '.prix.yml',
    'AGENTS.md',
    'CLAUDE.md',
    '.cursorrules'
];
const MAX_TOTAL_RULE_CHARS = 6000; // ~1,500 tokens
const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes
const rulesCache = new Map();
function clearRepoRulesCache() {
    rulesCache.clear();
}
/**
 * Clamp and combine discovered repo rule files into a concise prompt block.
 */
function buildRepoRulesText(files, maxChars = MAX_TOTAL_RULE_CHARS) {
    const sources = [];
    const sections = [];
    let remaining = maxChars;
    for (const file of files) {
        const trimmed = file.content.trim();
        if (!trimmed || remaining <= 60)
            continue;
        sources.push(file.path);
        const header = `### ${file.path}\n`;
        const budget = Math.max(0, remaining - header.length - 4);
        const body = trimmed.length > budget
            ? `${trimmed.slice(0, budget)}\n... [truncated]`
            : trimmed;
        const block = `${header}${body}`;
        sections.push(block);
        remaining -= block.length + 2;
    }
    return {
        sources,
        text: sections.join('\n\n')
    };
}
/**
 * Fetch and cache repo rule files for a repository ref via an AgentToolBackend.
 */
async function loadRepoRules(cacheKey, backend, ttlMs = DEFAULT_TTL_MS) {
    const cached = rulesCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < ttlMs) {
        return cached;
    }
    const found = [];
    const reads = await Promise.allSettled(exports.REPO_RULE_FILES.map(async (path) => ({
        path,
        content: await backend.readFile(path)
    })));
    for (const result of reads) {
        if (result.status === 'fulfilled' && result.value.content) {
            found.push({ path: result.value.path, content: result.value.content });
        }
    }
    const { sources, text } = buildRepoRulesText(found);
    const bundle = {
        sources,
        combinedPromptText: text,
        fetchedAt: Date.now()
    };
    rulesCache.set(cacheKey, bundle);
    return bundle;
}
/**
 * Extract exported symbol names touched by a unified diff patch.
 */
function extractChangedExportSymbols(rawPatch) {
    const symbols = new Set();
    const pattern = /^[+-]\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/;
    for (const line of rawPatch.split(/\r?\n/)) {
        const match = line.match(pattern);
        if (match && match[1]) {
            symbols.add(match[1]);
            if (symbols.size >= 8)
                break;
        }
    }
    return Array.from(symbols);
}
/**
 * Compute a lightweight 1-hop blast radius summary for changed exports.
 */
async function computeBlastRadius(changedExports, backend, maxSymbols = 5) {
    const targets = changedExports.slice(0, maxSymbols);
    if (targets.length === 0) {
        return { changedSymbols: [], totalDownstreamCallers: 0, badgeMarkdown: '' };
    }
    const changedSymbols = [];
    let totalDownstreamCallers = 0;
    const lookups = await Promise.allSettled(targets.map(async (symbol) => ({
        symbol,
        hits: await backend.searchSymbol(symbol)
    })));
    for (const result of lookups) {
        if (result.status !== 'fulfilled')
            continue;
        const { symbol, hits } = result.value;
        const uniqueFiles = Array.from(new Set(hits.map(h => h.path)));
        totalDownstreamCallers += uniqueFiles.length;
        changedSymbols.push({
            symbol,
            callerCount: uniqueFiles.length,
            sampleCallers: uniqueFiles.slice(0, 3)
        });
    }
    if (totalDownstreamCallers === 0) {
        return { changedSymbols, totalDownstreamCallers: 0, badgeMarkdown: '' };
    }
    const level = totalDownstreamCallers >= 10
        ? 'HIGH'
        : totalDownstreamCallers >= 4
            ? 'MEDIUM'
            : 'LOW';
    const details = changedSymbols
        .filter(s => s.callerCount > 0)
        .map(s => `\`${s.symbol}\` (${s.callerCount})`)
        .join(', ');
    return {
        changedSymbols,
        totalDownstreamCallers,
        badgeMarkdown: `**Blast Radius (${level}):** ${totalDownstreamCallers} downstream file(s) reference changed exports — ${details}`
    };
}
//# sourceMappingURL=repo-rules.js.map