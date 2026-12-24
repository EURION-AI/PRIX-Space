"use strict";
/**
 * PRIX Diff Utilities
 *
 * Line-annotated unified diff formatting and risk-weighted token-budget
 * hunk packing for accurate line-number references and lower token usage.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.estimateTokens = estimateTokens;
exports.annotateDiffWithLineNumbers = annotateDiffWithLineNumbers;
exports.parseHunks = parseHunks;
exports.scoreFileRisk = scoreFileRisk;
exports.packDiffsWithinBudget = packDiffsWithinBudget;
exports.isLineInDiffHunks = isLineInDiffHunks;
/**
 * Rough, zero-dependency token estimator (~3.8 chars per token for code diffs).
 */
function estimateTokens(text) {
    if (!text)
        return 0;
    return Math.ceil(text.length / 3.8);
}
/**
 * Convert a unified diff patch into explicit line-numbered format so the LLM
 * never has to mentally count hunk offsets.
 *
 * Example output:
 *   @@ -10,3 +10,4 @@
 *     10: const a = 1
 *    -11: const b = 2
 *    +11: const b = getVal()
 *    +12: if (!b) throw new Error('missing')
 */
function annotateDiffWithLineNumbers(patch) {
    if (!patch)
        return '';
    const rawLines = patch.split('\n');
    const out = [];
    let oldLine = 0;
    let newLine = 0;
    for (const line of rawLines) {
        const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
        if (hunkMatch) {
            oldLine = parseInt(hunkMatch[1], 10);
            newLine = parseInt(hunkMatch[2], 10);
            out.push(line);
            continue;
        }
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
            out.push(line);
            continue;
        }
        if (line.startsWith('+')) {
            out.push(`+${newLine}: ${line.slice(1)}`);
            newLine++;
        }
        else if (line.startsWith('-')) {
            out.push(`-${oldLine}: ${line.slice(1)}`);
            oldLine++;
        }
        else if (line.startsWith('\\')) {
            out.push(line);
        }
        else {
            const content = line.startsWith(' ') ? line.slice(1) : line;
            out.push(` ${newLine}: ${content}`);
            oldLine++;
            newLine++;
        }
    }
    return out.join('\n');
}
/**
 * Parse a unified diff into structured hunks with exact added/removed line numbers.
 */
function parseHunks(patch) {
    if (!patch)
        return [];
    const hunks = [];
    const lines = patch.split('\n');
    let current = null;
    let oldLine = 0;
    let newLine = 0;
    for (const line of lines) {
        const match = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
        if (match) {
            if (current)
                hunks.push(current);
            oldLine = parseInt(match[1], 10);
            newLine = parseInt(match[2], 10);
            current = {
                header: line,
                oldStart: oldLine,
                newStart: newLine,
                lines: [line],
                addedLines: [],
                removedLines: []
            };
            continue;
        }
        if (!current)
            continue;
        current.lines.push(line);
        if (line.startsWith('+')) {
            current.addedLines.push(newLine);
            newLine++;
        }
        else if (line.startsWith('-')) {
            current.removedLines.push(oldLine);
            oldLine++;
        }
        else if (!line.startsWith('\\')) {
            oldLine++;
            newLine++;
        }
    }
    if (current)
        hunks.push(current);
    return hunks;
}
/**
 * Heuristic risk score for prioritizing which files receive LLM token budget first.
 */
function scoreFileRisk(filename, patch) {
    const lower = filename.toLowerCase();
    const lowerPatch = patch.toLowerCase();
    let score = 10;
    // High-risk paths
    if (/(auth|security|crypto|token|secret|permission|rbac|oauth|jwt)/.test(lower))
        score += 45;
    if (/(api|route|controller|handler|webhook|middleware|server)/.test(lower))
        score += 30;
    if (/(db|database|sql|query|migration|schema|model|repository)/.test(lower))
        score += 30;
    if (/(payment|billing|stripe|checkout|eligibility|quota)/.test(lower))
        score += 35;
    // Lower-risk paths
    if (/(test|spec|__tests__|mock|fixture)/.test(lower))
        score -= 12;
    if (/\.(md|txt|json|css|scss|svg|png|lock)$/i.test(lower))
        score -= 20;
    // High-risk diff content signals
    if (/(eval\(|exec\(|spawn\(|dangerouslysetinnerhtml|innerhtml|sql|select\s+.*\$\{)/.test(lowerPatch)) {
        score += 35;
    }
    if (/(async|await|promise|mutex|lock|transaction|rollback|begin)/.test(lowerPatch)) {
        score += 15;
    }
    if (/(password|api_key|private_key|bearer|authorization)/.test(lowerPatch)) {
        score += 25;
    }
    return Math.max(0, score);
}
/**
 * Pack the highest-risk file diffs inside a hard token budget, annotating every
 * line with exact old/new line numbers.
 */
function packDiffsWithinBudget(files, maxBudgetTokens) {
    const scored = files
        .filter(f => f.patch && f.patch.trim().length > 0)
        .map(f => {
        const annotated = annotateDiffWithLineNumbers(f.patch);
        return {
            ...f,
            annotated,
            riskScore: scoreFileRisk(f.filename, f.patch),
            estimatedTokens: estimateTokens(annotated)
        };
    })
        .sort((a, b) => b.riskScore - a.riskScore || a.estimatedTokens - b.estimatedTokens);
    const included = [];
    const omitted = [];
    let totalEstimatedTokens = 0;
    for (const item of scored) {
        if (totalEstimatedTokens + item.estimatedTokens <= maxBudgetTokens) {
            included.push(item);
            totalEstimatedTokens += item.estimatedTokens;
        }
        else {
            omitted.push(item.filename);
        }
    }
    return { included, omitted, totalEstimatedTokens };
}
/**
 * Check whether a reported line number actually falls within a changed hunk
 * (with optional padding for surrounding context lines).
 */
function isLineInDiffHunks(line, patch, padding = 3) {
    const hunks = parseHunks(patch);
    if (hunks.length === 0)
        return true;
    for (const hunk of hunks) {
        if (hunk.addedLines.length === 0 && hunk.removedLines.length === 0)
            continue;
        const minAdded = hunk.addedLines.length > 0 ? Math.min(...hunk.addedLines) : hunk.newStart;
        const maxAdded = hunk.addedLines.length > 0 ? Math.max(...hunk.addedLines) : hunk.newStart;
        if (line >= minAdded - padding && line <= maxAdded + padding) {
            return true;
        }
    }
    return false;
}
//# sourceMappingURL=diff-utils.js.map