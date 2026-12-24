"use strict";
/**
 * PRIX SEARCH/REPLACE Patch Engine
 *
 * Applies targeted SEARCH/REPLACE edit blocks to source files instead of
 * rewriting whole functions. Supports exact match, trimmed-line match, and
 * normalized-whitespace match with indentation preservation.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseSearchReplaceBlocks = parseSearchReplaceBlocks;
exports.hasSearchReplaceBlocks = hasSearchReplaceBlocks;
exports.applySearchReplaceBlocks = applySearchReplaceBlocks;
const BLOCK_REGEX = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>> REPLACE/g;
/**
 * Parse one or more SEARCH/REPLACE blocks from LLM output.
 */
function parseSearchReplaceBlocks(text) {
    if (!text)
        return [];
    const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
    const blocks = [];
    let match;
    BLOCK_REGEX.lastIndex = 0;
    while ((match = BLOCK_REGEX.exec(cleaned)) !== null) {
        blocks.push({
            search: match[1],
            replace: match[2]
        });
    }
    return blocks;
}
/**
 * Detect whether a string contains at least one SEARCH/REPLACE block.
 */
function hasSearchReplaceBlocks(text) {
    return /<<<<<<< SEARCH\r?\n[\s\S]*?\r?\n=======\r?\n[\s\S]*?\r?\n>>>>>>> REPLACE/.test(text);
}
function getLeadingIndent(line) {
    const match = line.match(/^(\s*)/);
    return match ? match[1] : '';
}
function reindentBlock(block, targetIndent) {
    const lines = block.split('\n');
    let minIndent = Infinity;
    for (const line of lines) {
        if (line.trim().length > 0) {
            minIndent = Math.min(minIndent, getLeadingIndent(line).length);
        }
    }
    if (!Number.isFinite(minIndent))
        return block;
    return lines
        .map(line => {
        if (line.trim().length === 0)
            return '';
        const relative = Math.max(0, getLeadingIndent(line).length - minIndent);
        return targetIndent + ' '.repeat(relative) + line.trimStart();
    })
        .join('\n');
}
function applySingleBlock(source, block) {
    if (!block.search) {
        return { matched: false, content: source, reason: 'Empty SEARCH block' };
    }
    // Normalize CRLF -> LF internally while remembering original style
    const normalizedSource = source.replace(/\r\n/g, '\n');
    const normalizedSearch = block.search.replace(/\r\n/g, '\n');
    const normalizedReplace = block.replace.replace(/\r\n/g, '\n');
    // Strategy 1: Exact substring match (must be unique)
    const exactIdx = normalizedSource.indexOf(normalizedSearch);
    if (exactIdx !== -1) {
        const secondIdx = normalizedSource.indexOf(normalizedSearch, exactIdx + 1);
        if (secondIdx !== -1) {
            return {
                matched: false,
                content: source,
                reason: 'SEARCH block matched multiple locations (ambiguous)'
            };
        }
        const updated = normalizedSource.slice(0, exactIdx) +
            normalizedReplace +
            normalizedSource.slice(exactIdx + normalizedSearch.length);
        return { matched: true, content: updated, strategy: 'exact' };
    }
    // Strategy 2: Trimmed line-by-line match (tolerates indentation drift)
    const srcLines = normalizedSource.split('\n');
    const searchLines = normalizedSearch.split('\n');
    const searchTrimmed = searchLines.map(l => l.trim());
    const trimmedMatches = [];
    for (let i = 0; i <= srcLines.length - searchLines.length; i++) {
        let ok = true;
        for (let j = 0; j < searchLines.length; j++) {
            if (srcLines[i + j].trim() !== searchTrimmed[j]) {
                ok = false;
                break;
            }
        }
        if (ok)
            trimmedMatches.push(i);
    }
    if (trimmedMatches.length === 1) {
        const startIdx = trimmedMatches[0];
        const anchorLine = srcLines.slice(startIdx, startIdx + searchLines.length).find(l => l.trim()) || '';
        const reindented = reindentBlock(normalizedReplace, getLeadingIndent(anchorLine));
        const nextLines = [
            ...srcLines.slice(0, startIdx),
            ...reindented.split('\n'),
            ...srcLines.slice(startIdx + searchLines.length)
        ];
        return { matched: true, content: nextLines.join('\n'), strategy: 'trimmed' };
    }
    if (trimmedMatches.length > 1) {
        return {
            matched: false,
            content: source,
            reason: 'Trimmed SEARCH block matched multiple locations (ambiguous)'
        };
    }
    // Strategy 3: Collapsed internal whitespace match
    const collapse = (s) => s.trim().replace(/\s+/g, ' ');
    const searchCollapsed = searchLines.map(collapse);
    const wsMatches = [];
    for (let i = 0; i <= srcLines.length - searchLines.length; i++) {
        let ok = true;
        for (let j = 0; j < searchLines.length; j++) {
            if (collapse(srcLines[i + j]) !== searchCollapsed[j]) {
                ok = false;
                break;
            }
        }
        if (ok)
            wsMatches.push(i);
    }
    if (wsMatches.length === 1) {
        const startIdx = wsMatches[0];
        const anchorLine = srcLines.slice(startIdx, startIdx + searchLines.length).find(l => l.trim()) || '';
        const reindented = reindentBlock(normalizedReplace, getLeadingIndent(anchorLine));
        const nextLines = [
            ...srcLines.slice(0, startIdx),
            ...reindented.split('\n'),
            ...srcLines.slice(startIdx + searchLines.length)
        ];
        return { matched: true, content: nextLines.join('\n'), strategy: 'normalized' };
    }
    return {
        matched: false,
        content: source,
        reason: 'SEARCH block not found in target file'
    };
}
/**
 * Apply all parsed SEARCH/REPLACE blocks sequentially to source code.
 */
function applySearchReplaceBlocks(source, blocks) {
    const usesCRLF = source.includes('\r\n');
    let content = source.replace(/\r\n/g, '\n');
    let applied = 0;
    const failed = [];
    const strategyUsed = [];
    for (const block of blocks) {
        const res = applySingleBlock(content, block);
        if (res.matched && res.strategy) {
            content = res.content;
            applied++;
            strategyUsed.push(res.strategy);
        }
        else {
            failed.push({ block, reason: res.reason || 'Failed to apply block' });
        }
    }
    if (usesCRLF) {
        content = content.replace(/\n/g, '\r\n');
    }
    return {
        success: failed.length === 0 && applied > 0,
        content,
        applied,
        failed,
        strategyUsed
    };
}
//# sourceMappingURL=search-replace.js.map