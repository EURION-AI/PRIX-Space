"use strict";
/**
 * PRIX Static Analysis Module
 *
 * Runs deterministic checks BEFORE any LLM call:
 * 1. Built-in zero-latency secret/credential scanner
 * 2. Optional auto-detected CLI engines (oxlint, ruff, semgrep)
 * 3. Safe lightweight syntax/bug heuristics fallback
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.scanForSecrets = scanForSecrets;
exports.analyzeStatic = analyzeStatic;
exports.formatStaticAnalysisFindings = formatStaticAnalysisFindings;
const child_process_1 = require("child_process");
const fs_1 = require("fs");
const os_1 = require("os");
const path = __importStar(require("path"));
const SECRET_PATTERNS = [
    {
        rule: 'secret-aws-key',
        regex: /\bAKIA[0-9A-Z]{16}\b/,
        message: 'Possible hardcoded AWS Access Key ID detected'
    },
    {
        rule: 'secret-github-token',
        regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/,
        message: 'Possible hardcoded GitHub token detected'
    },
    {
        rule: 'secret-openai-key',
        regex: /\bsk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{24,}\b/,
        message: 'Possible hardcoded OpenAI / OpenRouter API key detected'
    },
    {
        rule: 'secret-hf-token',
        regex: /\bhf_[A-Za-z0-9]{30,}\b/,
        message: 'Possible hardcoded Hugging Face token detected'
    },
    {
        rule: 'secret-private-key',
        regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
        message: 'Private key material detected in source code'
    },
    {
        rule: 'secret-groq-key',
        regex: /\bgsk_[A-Za-z0-9]{24,}\b/,
        message: 'Possible hardcoded Groq API key detected'
    },
    {
        rule: 'secret-slack-token',
        regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
        message: 'Possible hardcoded Slack token detected'
    },
    {
        rule: 'secret-stripe-key',
        regex: /\bsk_(?:live|test)_[A-Za-z0-9]{24,}\b/,
        message: 'Possible hardcoded Stripe secret key detected'
    }
];
const cliAvailabilityCache = new Map();
function isCliAvailable(bin) {
    if (cliAvailabilityCache.has(bin)) {
        return cliAvailabilityCache.get(bin);
    }
    const res = (0, child_process_1.spawnSync)(bin, ['--version'], {
        stdio: 'ignore',
        timeout: 3000
    });
    const ok = res.status === 0;
    cliAvailabilityCache.set(bin, ok);
    return ok;
}
/**
 * Built-in secret leak scanner (runs in microseconds, zero external deps).
 */
function scanForSecrets(content) {
    const findings = [];
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
        const trimmed = line.trim();
        // Ignore obvious placeholders / examples
        if (/your_.*_here|example|placeholder|dummy|REDACTED/i.test(trimmed))
            return;
        for (const pattern of SECRET_PATTERNS) {
            if (pattern.regex.test(line)) {
                findings.push({
                    line: idx + 1,
                    severity: 'error',
                    message: pattern.message,
                    rule: pattern.rule,
                    tool: 'secrets'
                });
            }
        }
    });
    return findings;
}
function withTempFile(filename, content, fn) {
    const dir = (0, fs_1.mkdtempSync)(path.join((0, os_1.tmpdir)(), 'prix-scan-'));
    const safeBase = path.basename(filename) || 'file.txt';
    const fullPath = path.join(dir, safeBase);
    (0, fs_1.writeFileSync)(fullPath, content, 'utf8');
    try {
        return fn(fullPath);
    }
    finally {
        try {
            (0, fs_1.rmSync)(dir, { recursive: true, force: true });
        }
        catch { }
    }
}
function runOxlint(filePath) {
    if (!isCliAvailable('oxlint'))
        return [];
    try {
        const res = (0, child_process_1.spawnSync)('oxlint', ['--format', 'json', filePath], {
            encoding: 'utf8',
            timeout: 8000
        });
        if (!res.stdout)
            return [];
        const parsed = JSON.parse(res.stdout);
        const diagnostics = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
        return diagnostics.slice(0, 25).map((d) => ({
            line: d.labels?.[0]?.span?.line || d.line,
            severity: d.severity === 'error' ? 'error' : 'warning',
            message: d.message || 'Oxlint issue',
            rule: d.code || 'oxlint',
            tool: 'oxlint'
        }));
    }
    catch {
        return [];
    }
}
function runRuff(filePath) {
    if (!isCliAvailable('ruff'))
        return [];
    try {
        const res = (0, child_process_1.spawnSync)('ruff', ['check', '--output-format', 'json', filePath], {
            encoding: 'utf8',
            timeout: 8000
        });
        if (!res.stdout)
            return [];
        const parsed = JSON.parse(res.stdout);
        if (!Array.isArray(parsed))
            return [];
        return parsed.slice(0, 25).map((d) => ({
            line: d.location?.row,
            severity: 'warning',
            message: d.message || 'Ruff issue',
            rule: d.code || 'ruff',
            tool: 'ruff'
        }));
    }
    catch {
        return [];
    }
}
function runSemgrep(filePath) {
    if (!isCliAvailable('semgrep'))
        return [];
    try {
        const res = (0, child_process_1.spawnSync)('semgrep', ['scan', '--quiet', '--json', '--config', 'auto', filePath], { encoding: 'utf8', timeout: 15000 });
        if (!res.stdout)
            return [];
        const parsed = JSON.parse(res.stdout);
        const results = Array.isArray(parsed?.results) ? parsed.results : [];
        return results.slice(0, 25).map((r) => ({
            line: r.start?.line,
            severity: r.extra?.severity === 'ERROR' ? 'error' : 'warning',
            message: r.extra?.message || r.check_id || 'Semgrep finding',
            rule: r.check_id || 'semgrep',
            tool: 'semgrep'
        }));
    }
    catch {
        return [];
    }
}
/**
 * Lightweight fallback heuristics for security/runtime footguns when CLI
 * linters are not installed.
 */
function runLightHeuristics(content, ext) {
    const findings = [];
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
        const lineNum = idx + 1;
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) {
            return;
        }
        if (/\beval\s*\(/.test(line)) {
            findings.push({
                line: lineNum,
                severity: 'error',
                message: 'Avoid eval() — potential code injection risk',
                rule: 'no-eval',
                tool: 'heuristic'
            });
        }
        if (ext === 'ts' || ext === 'tsx' || ext === 'js' || ext === 'jsx') {
            if (/dangerouslySetInnerHTML/.test(line)) {
                findings.push({
                    line: lineNum,
                    severity: 'warning',
                    message: 'dangerouslySetInnerHTML used — ensure input is sanitized',
                    rule: 'xss-dangerously-set-html',
                    tool: 'heuristic'
                });
            }
            if (/\b(?:SELECT|INSERT|UPDATE|DELETE)\b.*\$\{/i.test(line)) {
                findings.push({
                    line: lineNum,
                    severity: 'error',
                    message: 'Possible SQL injection via string interpolation',
                    rule: 'sql-injection',
                    tool: 'heuristic'
                });
            }
        }
        if (ext === 'py') {
            if (/\b(?:pickle\.loads|yaml\.load\s*\((?!.*Loader=))/.test(line)) {
                findings.push({
                    line: lineNum,
                    severity: 'error',
                    message: 'Unsafe deserialization detected',
                    rule: 'unsafe-deserialization',
                    tool: 'heuristic'
                });
            }
        }
    });
    return findings;
}
/**
 * Main static analysis entrypoint.
 * Always runs built-in secret scanning + auto-detected CLI analyzers + lightweight heuristics.
 */
async function analyzeStatic(content, filename) {
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    const findings = [...scanForSecrets(content)];
    const isJsTs = ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs'].includes(ext);
    const isPy = ext === 'py';
    if (isJsTs || isPy) {
        const cliFindings = withTempFile(filename, content, fullPath => {
            const collected = [];
            if (isJsTs)
                collected.push(...runOxlint(fullPath));
            if (isPy)
                collected.push(...runRuff(fullPath));
            collected.push(...runSemgrep(fullPath));
            return collected;
        });
        findings.push(...cliFindings);
    }
    findings.push(...runLightHeuristics(content, ext));
    // Deduplicate identical (line, rule) findings
    const seen = new Set();
    const deduped = findings.filter(f => {
        const key = `${f.line ?? 0}:${f.rule ?? ''}:${f.message}`;
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
    return {
        filename,
        findings: deduped
    };
}
/**
 * Format static analysis findings for injection into the LLM prompt.
 */
function formatStaticAnalysisFindings(findings) {
    if (findings.length === 0) {
        return 'Static analysis: No secrets, syntax errors, or high-signal issues detected.';
    }
    const formatted = findings
        .map(f => {
        const tool = f.tool ? `[${f.tool}] ` : '';
        const line = f.line ? `line ${f.line} ` : '';
        const rule = f.rule ? `[${f.rule}]` : '';
        return `- ${f.severity.toUpperCase()} ${tool}${line}${rule}: ${f.message}`;
    })
        .join('\n');
    return `Static analysis detected:\n${formatted}`;
}
//# sourceMappingURL=static-analyzer.js.map