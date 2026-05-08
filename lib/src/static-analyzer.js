"use strict";
/**
 * Static Analysis Module
 * Runs deterministic static analysis before LLM review
 * Uses simple regex-based checks for syntax errors
 * Injects findings into LLM prompt for context
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.analyzeStatic = analyzeStatic;
exports.formatStaticAnalysisFindings = formatStaticAnalysisFindings;
/**
 * Analyze Python for basic syntax issues
 */
function analyzePythonBasic(content) {
    const findings = [];
    const lines = content.split('\n');
    // Check for common Python issues
    lines.forEach((line, idx) => {
        const lineNum = idx + 1;
        const trimmed = line.trim();
        // Check for unmatched brackets
        const openBrackets = (line.match(/\(/g) || []).length;
        const closeBrackets = (line.match(/\)/g) || []).length;
        if (openBrackets !== closeBrackets) {
            findings.push({
                line: lineNum,
                severity: 'warning',
                message: 'Unmatched parentheses detected',
                rule: 'syntax-balance'
            });
        }
        // Check for unmatched braces
        const openBraces = (line.match(/\{/g) || []).length;
        const closeBraces = (line.match(/\}/g) || []).length;
        if (openBraces !== closeBraces) {
            findings.push({
                line: lineNum,
                severity: 'warning',
                message: 'Unmatched braces detected',
                rule: 'syntax-balance'
            });
        }
    });
    return findings;
}
/**
 * Analyze JavaScript/TypeScript for basic syntax issues
 */
function analyzeJavaScriptBasic(content) {
    const findings = [];
    const lines = content.split('\n');
    // Check for common JS/TS issues
    lines.forEach((line, idx) => {
        const lineNum = idx + 1;
        const trimmed = line.trim();
        // Check for unmatched brackets
        const openBrackets = (line.match(/\(/g) || []).length;
        const closeBrackets = (line.match(/\)/g) || []).length;
        if (openBrackets !== closeBrackets) {
            findings.push({
                line: lineNum,
                severity: 'warning',
                message: 'Unmatched parentheses detected',
                rule: 'syntax-balance'
            });
        }
        // Check for unmatched braces
        const openBraces = (line.match(/\{/g) || []).length;
        const closeBraces = (line.match(/\}/g) || []).length;
        if (openBraces !== closeBraces) {
            findings.push({
                line: lineNum,
                severity: 'warning',
                message: 'Unmatched braces detected',
                rule: 'syntax-balance'
            });
        }
        // Check for unmatched brackets
        const openSquare = (line.match(/\[/g) || []).length;
        const closeSquare = (line.match(/\]/g) || []).length;
        if (openSquare !== closeSquare) {
            findings.push({
                line: lineNum,
                severity: 'warning',
                message: 'Unmatched brackets detected',
                rule: 'syntax-balance'
            });
        }
    });
    return findings;
}
/**
 * Main static analysis function
 * Analyzes file content and returns findings
 */
async function analyzeStatic(content, filename) {
    const ext = filename.split('.').pop()?.toLowerCase();
    let findings = [];
    switch (ext) {
        case 'py':
            findings = analyzePythonBasic(content);
            break;
        case 'js':
        case 'jsx':
        case 'ts':
        case 'tsx':
            findings = analyzeJavaScriptBasic(content);
            break;
        default:
            // No static analysis for other file types
            break;
    }
    return {
        filename,
        findings
    };
}
/**
 * Format static analysis findings for injection into LLM prompt
 */
function formatStaticAnalysisFindings(findings) {
    if (findings.length === 0) {
        return '';
    }
    const formatted = findings.map(f => {
        const line = f.line ? ` line ${f.line}` : '';
        const rule = f.rule ? ` [${f.rule}]` : '';
        return `- ${f.severity.toUpperCase()}${line}${rule}: ${f.message}`;
    }).join('\n');
    return `Static analysis detected:\n${formatted}`;
}
//# sourceMappingURL=static-analyzer.js.map