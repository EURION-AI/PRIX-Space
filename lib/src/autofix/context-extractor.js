"use strict";
/**
 * Context Extractor for AI Autofix
 *
 * Extracts localized code context around issues WITHOUT sending entire files.
 * Goal: 200-800 token context instead of 59k tokens.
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
exports.extractIssueContext = extractIssueContext;
exports.formatContextForLLM = formatContextForLLM;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const ts_morph_1 = require("ts-morph");
// Configuration for context window sizes
const CONTEXT_CONFIG = {
    // Lines before/after the issue
    SURROUNDING_LINES: 40,
    // Max lines for containing function (if we can identify it)
    MAX_FUNCTION_LINES: 200,
    // Max total context size (approximate token limit)
    MAX_CONTEXT_CHARS: 4000
};
/**
 * Extract localized context for an issue
 * Returns minimal but sufficient context for LLM to generate a fix
 */
function extractIssueContext(workingDir, location) {
    const absPath = path.resolve(workingDir, location.filename);
    if (!fs.existsSync(absPath)) {
        console.error(`[CONTEXT] File not found: ${absPath}`);
        return null;
    }
    try {
        const content = fs.readFileSync(absPath, 'utf8');
        const lines = content.split('\n');
        const language = detectLanguage(absPath);
        // 1. Extract target lines (the problematic code)
        const targetStart = Math.max(0, location.startLine - 1);
        const targetEnd = Math.min(lines.length, location.endLine);
        const targetLines = lines.slice(targetStart, targetEnd).join('\n');
        // 2. Extract surrounding context (40 lines before/after)
        const contextStart = Math.max(0, location.startLine - 1 - CONTEXT_CONFIG.SURROUNDING_LINES);
        const contextEnd = Math.min(lines.length, location.endLine + CONTEXT_CONFIG.SURROUNDING_LINES);
        const surroundingContext = lines.slice(contextStart, contextEnd).join('\n');
        // 3. Try to identify containing function (for function-level replacement)
        const containingFunction = findContainingFunction(lines, location.startLine, language, absPath, content);
        // 4. Extract imports (critical for type resolution)
        const imports = language === 'typescript' || language === 'javascript'
            ? extractImports(lines)
            : undefined;
        const context = {
            filename: location.filename,
            targetLines,
            surroundingContext,
            containingFunction,
            imports,
            language
        };
        // Log context size for monitoring
        const totalSize = JSON.stringify(context).length;
        console.log(`[CONTEXT] Extracted ${totalSize} chars for ${location.filename}:${location.startLine}`);
        return context;
    }
    catch (err) {
        console.error(`[CONTEXT] Failed to extract context: ${err.message}`);
        return null;
    }
}
/**
 * Find the containing function for a given line
 * Uses ts-morph AST for reliable function detection (supports const/let/var/async/generics/exports)
 * Falls back to improved regex for Python and other languages
 */
function findContainingFunction(lines, targetLine, language, absPath, fileContent) {
    // Use ts-morph for TypeScript/JavaScript files (most reliable)
    if ((language === 'typescript' || language === 'javascript') &&
        fileContent &&
        absPath) {
        const result = findFunctionWithTsMorph(fileContent, targetLine, absPath, language);
        if (result)
            return result;
    }
    // Fallback: regex-based detection for Python and other languages, or when ts-morph fails
    return findFunctionWithRegex(lines, targetLine, language);
}
/**
 * Find containing function using ts-morph AST
 * Handles: function declarations, arrow functions (const/let/var), exports, async, generics
 */
function findFunctionWithTsMorph(content, targetLine, filePath, language) {
    try {
        const project = new ts_morph_1.Project({
            useInMemoryFileSystem: true,
            compilerOptions: {
                target: 99 // ESNext
            }
        });
        const sourceFile = project.createSourceFile(filePath, content, {
            overwrite: true
        });
        // Get all function-like declarations
        const functions = [];
        // Collect function declarations (function foo() {})
        for (const func of sourceFile.getFunctions()) {
            functions.push({
                name: func.getName() || 'anonymous',
                start: func.getStartLineNumber(),
                end: func.getEndLineNumber(),
                kind: 'function'
            });
        }
        // Collect arrow functions assigned to variables (const foo = () => {})
        // This is the KEY fix - ts-morph handles const/let/var/export/async/generics natively
        for (const varDecl of sourceFile.getVariableDeclarations()) {
            const initializer = varDecl.getInitializer();
            if (!initializer)
                continue;
            const initializerKind = initializer.getKind();
            // Arrow function: const foo = () => {} or const foo = async () => {}
            if (initializerKind === ts_morph_1.SyntaxKind.ArrowFunction) {
                const name = varDecl.getNameNode()?.getText() || 'anonymous';
                // Get the parent VariableStatement for the full range including 'const/let/var'
                const varStmt = varDecl.getParent();
                const fullStart = varStmt
                    ? varStmt.getStartLineNumber()
                    : initializer.getStartLineNumber();
                functions.push({
                    name,
                    start: fullStart,
                    end: initializer.getEndLineNumber(),
                    kind: 'arrow'
                });
            }
            // Function expression: const foo = function() {}
            if (initializerKind === ts_morph_1.SyntaxKind.FunctionExpression) {
                const name = varDecl.getNameNode()?.getText() ||
                    initializer.getName?.() ||
                    'anonymous';
                const varStmt = varDecl.getParent();
                const fullStart = varStmt
                    ? varStmt.getStartLineNumber()
                    : initializer.getStartLineNumber();
                functions.push({
                    name,
                    start: fullStart,
                    end: initializer.getEndLineNumber(),
                    kind: 'function-expression'
                });
            }
            // Method declarations in classes: foo() {}
            if (initializerKind === ts_morph_1.SyntaxKind.FunctionExpression ||
                initializerKind === ts_morph_1.SyntaxKind.ArrowFunction) {
                // Already handled above
            }
        }
        // Collect methods in classes
        for (const cls of sourceFile.getClasses()) {
            for (const method of cls.getMethods()) {
                functions.push({
                    name: method.getName() || 'anonymous',
                    start: method.getStartLineNumber(),
                    end: method.getEndLineNumber(),
                    kind: 'method'
                });
            }
        }
        // Collect exported function declarations
        for (const exportDecl of sourceFile.getExportedDeclarations()) {
            const declarations = Array.isArray(exportDecl)
                ? exportDecl[1]
                : [exportDecl];
            for (const decl of declarations) {
                const declKind = decl.getKind();
                // Named function export
                if (declKind === ts_morph_1.SyntaxKind.FunctionDeclaration) {
                    const name = decl.getName?.() || 'anonymous';
                    functions.push({
                        name,
                        start: decl.getStartLineNumber(),
                        end: decl.getEndLineNumber(),
                        kind: 'export-function'
                    });
                }
                // Variable export with arrow/function expression
                if (declKind === ts_morph_1.SyntaxKind.VariableDeclaration) {
                    const init = decl.getInitializer?.();
                    if (init) {
                        const initKind = init.getKind();
                        if (initKind === ts_morph_1.SyntaxKind.ArrowFunction ||
                            initKind === ts_morph_1.SyntaxKind.FunctionExpression) {
                            const varDecl = decl.getParent();
                            const fullStart = varDecl
                                ? varDecl.getStartLineNumber()
                                : decl.getStartLineNumber();
                            functions.push({
                                name: decl.getName?.() || 'anonymous',
                                start: fullStart,
                                end: init.getEndLineNumber(),
                                kind: 'export-arrow'
                            });
                        }
                    }
                }
            }
        }
        // Sort by start line
        functions.sort((a, b) => a.start - b.start);
        // Binary search: find the function that contains the target line
        // We want the innermost function (the one with the latest start that still starts before target)
        let bestMatch;
        for (const fn of functions) {
            // targetLine is 1-indexed from the caller
            if (fn.start <= targetLine && fn.end >= targetLine) {
                // This function contains the target line
                if (!bestMatch || fn.start > bestMatch.start) {
                    // Pick the innermost (latest starting) function
                    bestMatch = fn;
                }
            }
        }
        if (bestMatch) {
            const lines = content.split('\n');
            const fnCode = lines.slice(bestMatch.start - 1, bestMatch.end).join('\n');
            return {
                name: bestMatch.name,
                startLine: bestMatch.start,
                endLine: bestMatch.end,
                code: fnCode
            };
        }
        return undefined;
    }
    catch (e) {
        console.warn(`[CONTEXT] ts-morph function detection failed: ${e.message}`);
        return undefined;
    }
}
/**
 * Fallback regex-based function detection
 * Handles: function declarations, arrow functions, exports (with leading whitespace)
 */
function findFunctionWithRegex(lines, targetLine, language) {
    // Improved regex patterns that support indented functions, const/let/var, exports, async, generics
    // Key fixes from original:
    // 1. Added ^\\s* to handle indented functions
    // 2. Generic arrow: \\w+\\s*<[^>]*>\\s*\\([^)]*\\)\\s*=>
    // 3. More robust nested paren handling
    const functionPatterns = {
        typescript: /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*[:=<]\s*(?:async\s*)?(?:\([^)]*\)|\s*<\s*[^>]*\s*>\s*\([^)]*\))\s*=>|(?:const|let|var)\s+(\w+)\s*[:=]\s*(?:async\s*)?\([^)]*\)\s*\{)/,
        javascript: /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*[:=<]\s*(?:async\s*)?(?:\([^)]*\)|\s*<\s*[^>]*\s*>\s*\([^)]*\))\s*=>|(?:const|let|var)\s+(\w+)\s*[:=]\s*(?:async\s*)?\([^)]*\)\s*\{)/,
        // Python: def and async def
        python: /^\s*(?:async\s+)?def\s+(\w+)|^\s*(\w+)\s*=\s*(?:lambda|(?:async\s*)?def)/
    };
    const pattern = functionPatterns[language];
    if (!pattern)
        return undefined;
    // Find function start (search backwards from target line)
    let functionStart = -1;
    let functionName = '';
    for (let i = targetLine - 1; i >= 0; i--) {
        const line = lines[i];
        const match = line.match(pattern);
        if (match) {
            functionStart = i;
            functionName = match[1] || match[2] || match[3] || 'anonymous';
            // For brace-based languages, find the function end
            if (language === 'typescript' || language === 'javascript') {
                let braceCount = 0;
                let foundFirstBrace = false;
                for (let j = i; j < lines.length && j < i + CONTEXT_CONFIG.MAX_FUNCTION_LINES; j++) {
                    const checkLine = lines[j];
                    // Count braces (count ALL braces in the line, including first line)
                    for (const char of checkLine) {
                        if (char === '{') {
                            braceCount++;
                            foundFirstBrace = true;
                        }
                        else if (char === '}') {
                            braceCount--;
                        }
                    }
                    // Function ends when braces balance back to 0 after we've seen opening brace
                    if (foundFirstBrace && braceCount === 0 && j > i) {
                        const functionCode = lines.slice(i, j + 1).join('\n');
                        return {
                            name: functionName,
                            startLine: i + 1, // 1-indexed
                            endLine: j + 1,
                            code: functionCode
                        };
                    }
                }
            }
            // For Python or if brace detection failed, use indentation
            if (language === 'python') {
                const baseIndent = line.match(/^(\s*)/)?.[1]?.length || 0;
                for (let j = i + 1; j < lines.length && j < i + CONTEXT_CONFIG.MAX_FUNCTION_LINES; j++) {
                    const checkLine = lines[j];
                    const lineIndent = checkLine.match(/^(\s*)/)?.[1]?.length || 0;
                    // Empty lines or comments don't count
                    if (checkLine.trim() === '' || checkLine.trim().startsWith('#'))
                        continue;
                    // Function ends when we hit same or lower indentation
                    if (lineIndent <= baseIndent && checkLine.trim()) {
                        const functionCode = lines.slice(i, j).join('\n');
                        return {
                            name: functionName,
                            startLine: i + 1,
                            endLine: j,
                            code: functionCode
                        };
                    }
                }
            }
            break;
        }
    }
    return undefined;
}
/**
 * Extract import statements for type resolution context
 */
function extractImports(lines) {
    const imports = [];
    for (const line of lines) {
        // TypeScript/JavaScript import patterns
        if (/^\s*import\s+/.test(line) || /^\s*export\s+.*\s+from\s+/.test(line)) {
            imports.push(line.trim());
        }
        // CommonJS require
        else if (/^\s*(?:const|let|var)\s+.*\s+=\s+require\s*\(/.test(line)) {
            imports.push(line.trim());
        }
        // Stop after we hit non-import code (imports are usually at top)
        if (imports.length > 0 &&
            line.trim() &&
            !line.startsWith('import') &&
            !line.startsWith('//')) {
            // Continue a bit more for type imports
            if (!line.includes('from ') && !line.includes('require')) {
                break;
            }
        }
    }
    return imports.slice(0, 20); // Cap at 20 imports
}
/**
 * Detect language from file extension
 */
function detectLanguage(filename) {
    const ext = path.extname(filename).toLowerCase();
    const langMap = {
        '.ts': 'typescript',
        '.tsx': 'typescript',
        '.js': 'javascript',
        '.jsx': 'javascript',
        '.py': 'python',
        '.go': 'go',
        '.rs': 'rust',
        '.java': 'java',
        '.cpp': 'cpp',
        '.c': 'c',
        '.rb': 'ruby'
    };
    return langMap[ext] || 'unknown';
}
/**
 * Format context for LLM prompt
 * Returns a structured, token-efficient representation
 */
function formatContextForLLM(context) {
    const parts = [];
    parts.push(`File: ${context.filename}`);
    parts.push(`Language: ${context.language}`);
    if (context.imports && context.imports.length > 0) {
        parts.push(`\nRelevant Imports:`);
        context.imports.forEach(imp => parts.push(imp));
    }
    if (context.containingFunction) {
        parts.push(`\nContaining Function: ${context.containingFunction.name}`);
        parts.push(`\n\`\`\`${context.language}`);
        parts.push(context.containingFunction.code);
        parts.push('```');
        // Highlight the specific problematic lines within the function
        const targetStart = context.containingFunction.startLine;
        const issueStartInFunc = targetStart;
        const issueEndInFunc = targetStart + context.targetLines.split('\n').length - 1;
        parts.push(`\n[ISSUE LOCATION: lines ${issueStartInFunc}-${issueEndInFunc} within function]`);
    }
    else {
        // Fallback: show surrounding context
        parts.push(`\nCode Context:`);
        parts.push(`\n\`\`\`${context.language}`);
        parts.push(context.surroundingContext);
        parts.push('```');
        parts.push(`\n[ISSUE LOCATION: target code]`);
        parts.push(`\n\`\`\`${context.language}`);
        parts.push(context.targetLines);
        parts.push('```');
    }
    return parts.join('\n');
}
//# sourceMappingURL=context-extractor.js.map