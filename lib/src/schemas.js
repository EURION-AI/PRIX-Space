"use strict";
/**
 * STRUCTURED OUTPUT SCHEMAS
 *
 * This file defines JSON schemas for LLM responses to replace fragile regex parsing.
 * All LLM outputs should be validated against these schemas before use.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.validateReviewResponse = validateReviewResponse;
exports.parseStructuredResponse = parseStructuredResponse;
exports.renderReviewComment = renderReviewComment;
/**
 * Validate ReviewResponse against schema with PER-ISSUE TOLERANT validation
 * CRITICAL FIX: One malformed issue should not invalidate the entire response
 */
function validateReviewResponse(data) {
    try {
        if (!data || typeof data !== 'object') {
            return { valid: false, error: 'Response is not an object' };
        }
        if (!Array.isArray(data.issues)) {
            return { valid: false, error: 'Missing or invalid issues array' };
        }
        const totalIssues = data.issues.length;
        const validIssues = [];
        const errors = [];
        // CRITICAL: Per-issue tolerant validation
        for (const issue of data.issues) {
            const issueError = validateReviewIssue(issue);
            if (issueError) {
                errors.push(`Issue skipped: ${issueError}`);
                console.log(`PARSER: ⚠️ Skipping malformed issue: ${issueError}`);
            }
            else {
                validIssues.push(issue);
            }
        }
        if (validIssues.length === 0) {
            return {
                valid: false,
                error: `No valid issues found. Errors: ${errors.join('; ')}`,
                issuesRecovered: 0,
                totalIssues
            };
        }
        // Return partial response with valid issues only
        const partialResponse = {
            ...data,
            issues: validIssues
        };
        console.log(`PARSER: ✅ Per-issue validation: ${validIssues.length}/${totalIssues} issues recovered`);
        return {
            valid: true,
            parsed: partialResponse,
            issuesRecovered: validIssues.length,
            totalIssues
        };
    }
    catch (e) {
        return { valid: false, error: `Validation error: ${e}` };
    }
}
/**
 * Validate individual ReviewIssue
 */
function validateReviewIssue(issue) {
    const validSeverities = [
        'critical',
        'major',
        'minor',
        'info',
        'error',
        'warning',
        'performance',
        'security',
        'bug'
    ];
    const validTypes = [
        'security',
        'bug',
        'performance',
        'mutation',
        'syntax',
        'null-safety',
        'async',
        'memory',
        'best-practice',
        'logic',
        'error',
        'warning',
        'refactor',
        'style',
        'maintainability',
        'reliability',
        'usability',
        'accessibility'
    ];
    if (!validSeverities.includes(issue.severity)) {
        return `Invalid severity: ${issue.severity}`;
    }
    if (!validTypes.includes(issue.type)) {
        return `Invalid type: ${issue.type}`;
    }
    if (typeof issue.title !== 'string' || issue.title.trim().length === 0) {
        return 'Missing or empty title';
    }
    if (typeof issue.description !== 'string' ||
        issue.description.trim().length === 0) {
        return 'Missing or empty description';
    }
    if (typeof issue.impact !== 'string' || issue.impact.trim().length === 0) {
        return 'Missing or empty impact';
    }
    if (typeof issue.confidence !== 'number' ||
        issue.confidence < 0 ||
        issue.confidence > 1) {
        return 'Invalid confidence value';
    }
    if (typeof issue.startLine !== 'number' || issue.startLine < 1) {
        return 'Invalid startLine';
    }
    if (typeof issue.endLine !== 'number' || issue.endLine < issue.startLine) {
        return 'Invalid endLine';
    }
    return null;
}
/**
 * Parse JSON from LLM response with EXTREME tolerance for malformed outputs
 * This is CRITICAL - many valid detections are lost due to parser strictness
 */
function parseStructuredResponse(raw) {
    // CRITICAL: Add null check to prevent substring error
    if (!raw) {
        console.log('PARSER: Null or empty response received');
        return { success: false, error: 'Null or empty response' };
    }
    console.log('PARSER: Attempting to parse response, length:', raw.length);
    console.log('PARSER: Response preview:', raw.substring(0, 200));
    let jsonStr = raw;
    // 1. Try to extract JSON from markdown code blocks (most common)
    const jsonMatch = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (jsonMatch) {
        jsonStr = jsonMatch[1];
        console.log('PARSER: Extracted from markdown block');
    }
    // 1b. Try NDJSON FIRST (one JSON object per line) — most resilient format
    // A single malformed line won't nuke the entire response
    if (jsonStr.includes('\n')) {
        const ndjsonResult = tryParseNDJSON(jsonStr);
        if (ndjsonResult.issues.length > 0) {
            console.log(`PARSER: ✅ NDJSON parsing recovered ${ndjsonResult.issues.length} issues (per-line resilience)`);
            return { success: true, data: ndjsonResult };
        }
    }
    // 2. Try array boundaries (model may return NDJSON array: [{...}, {...}])
    if (!jsonMatch && raw.trimStart().startsWith('[')) {
        const braceStart = raw.indexOf('{');
        const braceEnd = raw.lastIndexOf('}');
        if (braceStart !== -1 && braceEnd !== -1 && braceEnd > braceStart) {
            jsonStr = raw.substring(braceStart, braceEnd + 1);
            console.log('PARSER: Extracted using brace boundaries');
            // If brace extraction got multiple objects (no array wrapping), wrap in array
            // Handle both comma-separated `{...},{...}` and NDJSON `{...}\n{...}` patterns
            if (jsonStr.startsWith('{')) {
                let depth = 0;
                let isMultiObject = false;
                for (let i = 0; i < jsonStr.length; i++) {
                    const ch = jsonStr[i];
                    if (ch === '{' || ch === '[')
                        depth++;
                    else if (ch === '}' || ch === ']')
                        depth--;
                    else if (depth === 0 && (ch === ',' || ch === '\n')) {
                        // Check if next non-whitespace is '{' — means another object follows
                        const rest = jsonStr.substring(i + 1).trimStart();
                        if (rest.startsWith('{')) {
                            isMultiObject = true;
                            break;
                        }
                    }
                }
                if (isMultiObject) {
                    jsonStr = '[' + jsonStr.replace(/\n+/g, ',') + ']';
                    console.log('PARSER: Wrapped multi-object brace extraction in array');
                }
            }
        }
    }
    // 3. Sanitize at byte level FIRST — strip non-UTF8 / encoding corruption
    // Provider-level corruption (e.g. U+FFFD replacement chars) breaks JSON.parse
    jsonStr = jsonStr
        .replace(/[\uFFFD]/g, '')
        .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '');
    // 4. Clean common JSON issues
    jsonStr = jsonStr
        .replace(/,\s*}/g, '}') // Remove trailing commas
        .replace(/,\s*]/g, ']') // Remove trailing commas in arrays
        .replace(/\\/g, '\\\\') // Escape backslashes
        .trim();
    console.log('PARSER: Cleaned JSON string length:', jsonStr.length);
    /**
     * Transform parsed JSON to handle NDJSON and array formats:
     * - `[{issue: {...}}]` → `{issues: [{...}]}`  (unwrap `issue` wrapper)
     * - `[{...}, {...}]` → `{issues: [{...}, {...}]}`  (bare array → issues wrapper)
     */
    function normalizeParsed(data) {
        if (Array.isArray(data)) {
            const issues = data.map((item) => item.issue || item);
            return { issues, confidence: 0.5 };
        }
        // Some formats have issues directly as object keys
        if (data && typeof data === 'object' && !Array.isArray(data.issues)) {
            // Check if it has issue-like keys
            if (data.startLine || data.severity || data.title) {
                return { issues: [data], confidence: data.confidence || 0.5 };
            }
            // Check for wrapped format: {issue: {...}, issue: {...}}
            const keys = Object.keys(data);
            const wrappedIssues = keys
                .map(k => (k.match(/^issue\d*$/) ? data[k] : null))
                .filter(Boolean);
            if (wrappedIssues.length > 0) {
                return { issues: wrappedIssues, confidence: 0.5 };
            }
        }
        return data;
    }
    // 4. Try parsing with multiple fallback strategies
    try {
        console.log('PARSER: Attempting direct JSON parse...');
        let parsed = JSON.parse(jsonStr);
        parsed = normalizeParsed(parsed);
        const validation = validateReviewResponse(parsed);
        if (validation.valid && validation.parsed) {
            console.log('PARSER: ✅ Direct parse successful');
            return { success: true, data: validation.parsed };
        }
        else {
            console.log('PARSER: ❌ Validation failed:', validation.error);
            // Don't give up - try fixing common issues
        }
    }
    catch (e) {
        console.log('PARSER: ❌ Direct parse failed:', e);
    }
    // 5. Attempt aggressive JSON repair for common LLM output issues
    try {
        console.log('PARSER: Attempting JSON repair...');
        const repaired = attemptJSONRepair(jsonStr);
        let parsed = JSON.parse(repaired);
        parsed = normalizeParsed(parsed);
        const validation = validateReviewResponse(parsed);
        if (validation.valid && validation.parsed) {
            console.log('PARSER: ✅ Repair successful');
            return { success: true, data: validation.parsed };
        }
        else {
            console.log('PARSER: ❌ Repair validation failed:', validation.error);
        }
    }
    catch (e) {
        console.log('PARSER: ❌ Repair failed:', e);
    }
    // 6. Last resort: try to extract partial issues array
    try {
        console.log('PARSER: Attempting partial extraction...');
        const partial = extractPartialIssues(raw);
        if (partial.issues.length > 0) {
            console.log('PARSER: ✅ Partial extraction successful, found', partial.issues.length, 'issues');
            return { success: true, data: partial };
        }
    }
    catch (e) {
        console.log('PARSER: ❌ Partial extraction failed:', e);
    }
    console.log('PARSER: ❌ All parsing methods failed');
    return {
        success: false,
        error: 'All parsing methods failed',
        parserFailed: true
    };
}
/**
 * Attempt to repair common JSON formatting issues from LLM output
 */
function attemptJSONRepair(jsonStr) {
    let repaired = jsonStr;
    // Fix unquoted property names
    repaired = repaired.replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g, '$1"$2"$3');
    // Fix single quotes to double quotes
    repaired = repaired.replace(/'/g, '"');
    // Fix missing quotes around string values
    repaired = repaired.replace(/([{,]\s*"[^"]+"\s*:\s*)([^"\[\{\d][^,\[\{]*?)(\s*[},])/g, '$1"$2"$3');
    // Remove comments
    repaired = repaired.replace(/\/\*[\s\S]*?\*\//g, '');
    repaired = repaired.replace(/\/\/.*$/gm, '');
    // Fix boolean values
    repaired = repaired.replace(/"(true|false)"/g, '$1');
    // Fix null values
    repaired = repaired.replace(/"null"/g, 'null');
    return repaired;
}
/**
 * Extract partial issues array from malformed response
 */
function extractPartialIssues(raw) {
    const issues = [];
    // Pre-sanitize the raw text to strip encoding corruption before regex matching
    const sanitized = raw
        .replace(/[\uFFFD]/g, '')
        .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '');
    // Try NDJSON first (most resilient — one broken line doesn't nuke everything)
    const ndjsonResult = tryParseNDJSON(sanitized);
    if (ndjsonResult.issues.length > 0) {
        console.log(`PARSER: ✅ NDJSON extraction recovered ${ndjsonResult.issues.length} issues`);
        return ndjsonResult;
    }
    // Improved regex pattern to handle malformed escape sequences
    // More permissive: allows for escaped quotes, backticks, and other malformed content
    const issuePattern = /\{[\s\S]*?"confidence"\s*:\s*[\d.]+\s*[\s\S]*?\}/g;
    const matches = sanitized.match(issuePattern);
    if (matches) {
        console.log(`PARSER: Found ${matches.length} potential issue objects with improved regex`);
        for (const match of matches) {
            try {
                // Pre-repair: fix common escape sequence issues
                // CRITICAL: Do NOT blindly replace \\ with \ — that breaks properly escaped strings
                const repairedMatch = match
                    .replace(/[\uFFFD]/g, '')
                    .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '');
                // Try to parse individual issue objects FIRST without aggressive escape mangling
                const fixed = attemptJSONRepair(repairedMatch);
                let rawIssue;
                try {
                    rawIssue = JSON.parse(fixed);
                }
                catch {
                    // If that failed, try light escape fixes (only specific patterns, not blanket \\ → \)
                    const retry = fixed
                        .replace(/\\"/g, '"')
                        .replace(/\\`/g, '`')
                        .replace(/"__main__\\":/g, '"__main__":');
                    rawIssue = JSON.parse(retry);
                }
                // Handle {"issue": {...}} wrapper format from NDJSON
                const issue = rawIssue.issue || rawIssue;
                // Minimal validation - if it has required fields, keep it
                if (issue.startLine && issue.severity && issue.title) {
                    issues.push(issue);
                    console.log(`PARSER: ✅ Successfully extracted issue: ${issue.title}`);
                }
            }
            catch (e) {
                console.log(`PARSER: ⚠️ Skipping malformed issue: ${e}`);
                // Skip malformed individual issues
            }
        }
    }
    console.log(`PARSER: Partial extraction complete: ${issues.length}/${matches?.length || 0} issues recovered`);
    return {
        issues,
        confidence: 0.5 // Low confidence for partial extraction
    };
}
/**
 * Try to parse NDJSON output (one JSON object per line)
 * This is more resilient — a single corrupt line doesn't nuke everything
 */
function tryParseNDJSON(raw) {
    const issues = [];
    const lines = raw.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === '[' || trimmed === ']' || trimmed === ',')
            continue;
        // Try to extract a JSON object from this line
        const objMatch = trimmed.match(/\{.*\}/);
        if (!objMatch)
            continue;
        const sanitizedLine = objMatch[0]
            .replace(/[\uFFFD]/g, '')
            .replace(/[^\x20-\x7E\x0A\x0D\x09\x80-\u{10FFFF}]/gu, '');
        try {
            const repaired = attemptJSONRepair(sanitizedLine);
            const obj = JSON.parse(repaired);
            if (obj && obj.startLine && obj.severity && obj.title) {
                issues.push(obj);
            }
        }
        catch {
            // Line failed — skip it, don't nuke everything
        }
    }
    return { issues, confidence: 0.5 };
}
/**
 * Generate lightweight fix direction for high-confidence simple issues
 */
function generateFixDirection(issue) {
    const desc = issue.description.toLowerCase();
    // Null check
    if (desc.includes('null') || desc.includes('undefined')) {
        return 'Add null/undefined checks before accessing properties or calling methods on this value.';
    }
    // Async/await
    if (desc.includes('async') ||
        desc.includes('await') ||
        desc.includes('promise')) {
        return 'Ensure async operations are properly awaited or handled with Promise chaining.';
    }
    // Type mismatch
    if (desc.includes('type') ||
        desc.includes('string') ||
        desc.includes('number')) {
        return 'Validate input types and add type coercion or type guards as needed.';
    }
    // Missing return
    if (desc.includes('return') || desc.includes('undefined return')) {
        return 'Ensure all code paths return a value or explicitly return undefined/null.';
    }
    // Variable not defined
    if (desc.includes('not defined') || desc.includes('reference')) {
        return 'Define the variable before use or check if it exists in scope.';
    }
    // Division by zero
    if (desc.includes('division') ||
        desc.includes('divide') ||
        desc.includes('/')) {
        return 'Validate denominator is not zero before performing division.';
    }
    return null;
}
/**
 * Render ReviewResponse to markdown comment with PROMINENT confidence display
 */
function renderReviewComment(issue, validationInfo) {
    const severityEmoji = {
        critical: '🔴',
        major: '🟠',
        minor: '🟡',
        info: '🔵',
        error: '🔴',
        warning: '🟠',
        performance: '⚡',
        security: '🔒',
        bug: '🐛'
    }[issue.severity] || '⚪';
    const severityLabel = {
        critical: 'Critical',
        major: 'Major',
        minor: 'Minor',
        info: 'Info',
        error: 'Error',
        warning: 'Warning',
        performance: 'Performance',
        security: 'Security',
        bug: 'Bug'
    }[issue.severity] || 'Unknown';
    const confidenceLevel = issue.confidence >= 0.8
        ? 'High'
        : issue.confidence >= 0.5
            ? 'Medium'
            : 'Low';
    const confidenceEmoji = issue.confidence >= 0.8 ? '✅' : issue.confidence >= 0.5 ? '⚠️' : '❌';
    const confidencePercent = Math.round(issue.confidence * 100);
    // PROMINENT confidence display at the top
    let markdown = `${severityEmoji} ${issue.type} | ${severityLabel}\n\n*${issue.title}*\n\n${issue.description}\n\n**Confidence:** ${confidenceEmoji} **${confidenceLevel}** (${confidencePercent}%)\n`;
    // Add risk level based on severity and confidence
    const riskLevel = issue.severity === 'critical' && issue.confidence >= 0.8
        ? '🔴 HIGH RISK'
        : issue.severity === 'major' && issue.confidence >= 0.7
            ? '🟠 MEDIUM RISK'
            : issue.severity === 'critical' && issue.confidence < 0.7
                ? '🟠 MEDIUM RISK'
                : '🟡 LOW RISK';
    markdown += `**Risk:** ${riskLevel}\n\n`;
    if (validationInfo) {
        const validationStatus = validationInfo.astValid
            ? '✅ Validated'
            : '⚠️ Unvalidated';
        markdown += `**Validated:** ${validationStatus}\n\n`;
    }
    if (issue.impact && !validationInfo?.skipImpact) {
        markdown += `---\n\n### 💡 Why this matters\n\n${issue.impact}\n\n---\n\n`;
    }
    // EXTREMELY SAFE FIXES ONLY: Only show for high-confidence, AST-validated, simple issues
    const isSafeFixType = [
        'null check',
        'missing await',
        'typo',
        'condition',
        'unused variable'
    ].some(safe => issue.title.toLowerCase().includes(safe) ||
        issue.description.toLowerCase().includes(safe));
    const isExtremelySafe = issue.fix &&
        validationInfo?.astValid &&
        issue.confidence >= 0.9 &&
        issue.severity !== 'critical' &&
        isSafeFixType;
    if (isExtremelySafe) {
        markdown += `<details>\n<summary>🛠 Suggested Fix</summary>\n\n\`\`\`diff\n${issue.fix}\n\`\`\`\n\n</details>\n\n---\n\n`;
    }
    if (validationInfo) {
        const validationStatus = validationInfo.astValid
            ? '✅ AST validation passed'
            : '❌ AST validation failed';
        markdown += `<details>\n<summary>⚙️ Validation</summary>\n\n${validationStatus}\n\n</details>\n\n`;
    }
    // Lightweight Suggested Fix Direction for high-confidence simple issues
    if (issue.confidence >= 0.85 && issue.severity !== 'critical' && !issue.fix) {
        const fixDirection = generateFixDirection(issue);
        if (fixDirection) {
            markdown += `<details>\n<summary>💡 Suggested Fix Direction</summary>\n\n${fixDirection}\n\n</details>\n\n`;
        }
    }
    return markdown;
}
//# sourceMappingURL=schemas.js.map