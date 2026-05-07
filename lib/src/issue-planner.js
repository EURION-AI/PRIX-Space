"use strict";
/**
 * Issue Planning System for Prix AI
 *
 * A multi-stage selective retrieval pipeline for generating implementation plans
 * Optimized for low token usage, fast execution, and actionable engineering plans.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.generatePlan = exports.formatPlanAsComment = exports.generateImplementationPlan = exports.expandContext = exports.retrieveFiles = exports.predictRelevantFiles = exports.mapRepositoryStructure = exports.IGNORED_PATTERNS = exports.SENSITIVE_FILE_PATTERNS = exports.generateAgenticPlanningPrompt = exports.generateCompactFallback = exports.extractRelevantSnippet = exports.validateFileExistsInTree = exports.heuristicFileSelection = exports.ISSUE_MODE_PROMPTS = exports.detectIssueMode = exports.generateFileSummary = exports.TOKEN_BUDGET = exports.TIER_LIMITS = void 0;
const octokit_1 = require("./octokit");
// =============================================================================
// TIER LIMITS (REDESIGNED FOR TOKEN EFFICIENCY)
// =============================================================================
exports.TIER_LIMITS = {
    free: {
        maxPhases: 1,
        maxFiles: 5,
        maxChars: 30000,
        maxRetrievalRounds: 1,
        enableContextExpansion: false,
        enableAdvancedAnalysis: false
    },
    starter: {
        maxPhases: 2,
        maxFiles: 10,
        maxChars: 75000,
        maxRetrievalRounds: 2,
        enableContextExpansion: true,
        enableAdvancedAnalysis: false
    },
    pro: {
        maxPhases: 5,
        maxFiles: 15,
        maxChars: 100000,
        maxRetrievalRounds: 3,
        enableContextExpansion: true,
        enableAdvancedAnalysis: true
    }
};
// =============================================================================
// HARD TOKEN BUDGET SYSTEM (NEW)
// =============================================================================
exports.TOKEN_BUDGET = {
    MAX_CONTEXT_TOKENS: 3500,
    MAX_RETRIEVED_FILES: 5,
    MAX_FILE_CHARS: 2000,
    MAX_SNIPPET_LINES: 80,
    MAX_RETRIES: 1,
    MAX_SUMMARY_CHARS: 300,
    MAX_SYMBOLS_PER_FILE: 10
};
/**
 * Generate semantic summary of a file without full content dump
 */
const generateFileSummary = async (content, path) => {
    const lines = content.split('\n');
    const symbols = [];
    // Extract symbols (component names, functions, exports)
    for (const line of lines) {
        // TypeScript/JavaScript exports
        const exportMatch = line.match(/export\s+(?:const|function|class|interface)\s+(\w+)/);
        if (exportMatch)
            symbols.push(exportMatch[1]);
        // React components
        const componentMatch = line.match(/function\s+(\w+)\s*\(|const\s+(\w+)\s*=/);
        if (componentMatch) {
            const name = componentMatch[1] || componentMatch[2];
            if (name && name[0] === name[0].toUpperCase())
                symbols.push(name);
        }
    }
    // Generate semantic summary based on path and symbols
    let summary = '';
    const filename = path.split('/').pop() || path;
    if (filename.includes('component') || symbols.some(s => s[0] === s[0].toUpperCase())) {
        summary = `UI component with exports: ${symbols.slice(0, exports.TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE).join(', ')}`;
    }
    else if (filename.includes('api') || filename.includes('route')) {
        summary = `API route handler with endpoints: ${symbols.slice(0, exports.TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE).join(', ')}`;
    }
    else if (filename.includes('hook') || filename.includes('use')) {
        summary = `React hook: ${symbols.slice(0, exports.TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE).join(', ')}`;
    }
    else if (filename.includes('util') || filename.includes('helper')) {
        summary = `Utility functions: ${symbols.slice(0, exports.TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE).join(', ')}`;
    }
    else if (symbols.length > 0) {
        summary = `Module exports: ${symbols.slice(0, exports.TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE).join(', ')}`;
    }
    else {
        summary = `File (${lines.length} lines)`;
    }
    return {
        path,
        summary: summary.substring(0, exports.TOKEN_BUDGET.MAX_SUMMARY_CHARS),
        symbols: symbols.slice(0, exports.TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE),
        estimatedLines: lines.length
    };
};
exports.generateFileSummary = generateFileSummary;
const detectIssueMode = (issueTitle, issueBody) => {
    const text = (issueTitle + ' ' + issueBody).toLowerCase();
    if (text.includes('button') || text.includes('component') || text.includes('layout') ||
        text.includes('responsive') || text.includes('mobile') || text.includes('nav')) {
        return 'ui';
    }
    if (text.includes('api') || text.includes('endpoint') || text.includes('auth') ||
        text.includes('database') || text.includes('server') || text.includes('backend')) {
        return 'backend';
    }
    if (text.includes('slow') || text.includes('performance') || text.includes('optimize') ||
        text.includes('bundle') || text.includes('render') || text.includes('cache')) {
        return 'performance';
    }
    if (text.includes('security') || text.includes('vulnerability') || text.includes('inject') ||
        text.includes('xss') || text.includes('csrf') || text.includes('auth')) {
        return 'security';
    }
    return 'general';
};
exports.detectIssueMode = detectIssueMode;
exports.ISSUE_MODE_PROMPTS = {
    ui: 'Senior frontend engineer. Focus on components, layouts, interactions.',
    backend: 'Senior backend engineer. Focus on APIs, auth, database.',
    performance: 'Performance specialist. Focus on bundle size, caching, queries.',
    security: 'Security engineer. Focus on injection, auth, sanitization.',
    general: 'Senior full-stack engineer. Provide implementation plan.'
};
// =============================================================================
// HEURISTIC FILE RETRIEVAL (NEW - TOKEN OPTIMIZATION)
// =============================================================================
const heuristicFileSelection = (issueTitle, issueBody, repoFiles, issueMode) => {
    const text = (issueTitle + ' ' + issueBody).toLowerCase();
    const selected = [];
    // UI issues - search components, pages, layouts
    if (issueMode === 'ui') {
        const uiPaths = repoFiles.filter(f => f.includes('component') ||
            f.includes('page') ||
            f.includes('layout') ||
            f.includes('nav') ||
            f.includes('button') ||
            f.includes('footer') ||
            f.includes('header'));
        selected.push(...uiPaths.slice(0, 5));
    }
    // Backend issues - search api, auth, db
    if (issueMode === 'backend') {
        const backendPaths = repoFiles.filter(f => f.includes('api') ||
            f.includes('auth') ||
            f.includes('db') ||
            f.includes('model') ||
            f.includes('controller') ||
            f.includes('service'));
        selected.push(...backendPaths.slice(0, 5));
    }
    // Default: select files matching keywords
    const keywords = text.split(/\s+/).filter(w => w.length > 3).slice(0, 5);
    for (const keyword of keywords) {
        const matches = repoFiles.filter(f => f.toLowerCase().includes(keyword));
        selected.push(...matches.slice(0, 2));
        if (selected.length >= 5)
            break;
    }
    return [...new Set(selected)].slice(0, exports.TOKEN_BUDGET.MAX_RETRIEVED_FILES);
};
exports.heuristicFileSelection = heuristicFileSelection;
// =============================================================================
// HALLUCINATION PROTECTION (NEW)
// =============================================================================
const validateFileExistsInTree = (filePath, repoFiles) => {
    const normalizedPath = filePath.replace(/^\//, '').replace(/\\/g, '/');
    return repoFiles.some(f => f.replace(/^\//, '').replace(/\\/g, '/') === normalizedPath);
};
exports.validateFileExistsInTree = validateFileExistsInTree;
// =============================================================================
// TARGETED SNIPPET RETRIEVAL (NEW)
// =============================================================================
const extractRelevantSnippet = (content, searchTerm, maxLines = exports.TOKEN_BUDGET.MAX_SNIPPET_LINES) => {
    const lines = content.split('\n');
    const relevantLines = [];
    const lowerSearchTerm = searchTerm.toLowerCase();
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.toLowerCase().includes(lowerSearchTerm)) {
            // Include context lines around the match
            const start = Math.max(0, i - 3);
            const end = Math.min(lines.length, i + maxLines / 2);
            for (let j = start; j < end; j++) {
                if (!relevantLines.includes(lines[j])) {
                    relevantLines.push(lines[j]);
                }
            }
            if (relevantLines.length >= maxLines)
                break;
        }
    }
    return relevantLines.slice(0, maxLines).join('\n');
};
exports.extractRelevantSnippet = extractRelevantSnippet;
// =============================================================================
// COMPACT FALLBACK MODE (NEW)
// =============================================================================
const generateCompactFallback = (issueTitle, relevantFiles, issueMode) => {
    const mode = issueMode;
    let suggestedAreas = [];
    if (mode === 'ui') {
        suggestedAreas = ['components', 'layouts', 'navigation', 'shared UI elements'];
    }
    else if (mode === 'backend') {
        suggestedAreas = ['API routes', 'controllers', 'models', 'middleware'];
    }
    else if (mode === 'performance') {
        suggestedAreas = ['rendering logic', 'database queries', 'bundle configuration', 'caching'];
    }
    else if (mode === 'security') {
        suggestedAreas = ['input validation', 'authentication flows', 'API endpoints', 'data sanitization'];
    }
    else {
        suggestedAreas = relevantFiles.slice(0, 3);
    }
    return `## Compact Implementation Plan

**Likely Affected Areas:**
${suggestedAreas.map(area => `- ${area}`).join('\n')}

**Suggested Tasks:**
- Analyze the issue requirements
- Identify necessary code changes
- Update affected files
- Test the implementation
- Verify no regressions

**Suggested Search Terms:**
${relevantFiles.slice(0, 3).map(f => f.split('/').pop()).join(', ')}

*Generated by Prix AI - Compact Fallback Mode*`;
};
exports.generateCompactFallback = generateCompactFallback;
// =============================================================================
// AGENTIC PROMPT GENERATION (NEW)
// =============================================================================
const generateAgenticPlanningPrompt = (issueTitle, issueBody, fileSummaries, issueMode) => {
    const modePrompt = exports.ISSUE_MODE_PROMPTS[issueMode];
    const summaryContext = fileSummaries
        .map(f => `- ${f.path}: ${f.summary}`)
        .join('\n');
    return `${modePrompt}

Issue: ${issueTitle}
Description: ${issueBody}

Files:
${summaryContext}

Return:
- Understanding (brief)
- Affected files (list)
- Implementation phases (3-5 tasks each)
- Risks (3-5 items)
- Testing checklist (3-5 items)
- AI prompts (2-3 specific)

Be concise. Focus on actionable tasks.`;
};
exports.generateAgenticPlanningPrompt = generateAgenticPlanningPrompt;
// =============================================================================
// SECURITY FILTERS
// =============================================================================
exports.SENSITIVE_FILE_PATTERNS = [
    /\.env$/,
    /\.env\./,
    /credentials/,
    /secret/,
    /private.*key/,
    /\.pem$/,
    /\.key$/,
    /password/,
    /token/,
    /\.aws/,
    /\.ssh/
];
exports.IGNORED_PATTERNS = [
    /node_modules/,
    /dist/,
    /build/,
    /\.next/,
    /coverage/,
    /\.min\.js$/,
    /\.bundle\.js$/,
    /\.generated\./,
    /vendor/,
    /\.map$/,
    /\.snap$/,
    /__pycache__/,
    /\.pyc$/,
    /\.egg-info/,
    /target/,
    /out/,
    /\.cache/,
    /\.vscode/,
    /\.idea/,
    /\.DS_Store$/,
    /Thumbs\.db$/
];
// =============================================================================
// STAGE 1: LIGHTWEIGHT REPOSITORY MAPPING
// =============================================================================
/**
 * Collect lightweight repository structure without loading file contents
 */
const mapRepositoryStructure = async (owner, repo, ref = 'HEAD') => {
    const structure = {
        folders: [],
        files: [],
        extensions: [],
        packageJson: null,
        frameworkHints: [],
        rootFiles: []
    };
    try {
        // Get repository tree recursively (limited depth for performance)
        const { data: tree } = await octokit_1.octokit.git.getTree({
            owner,
            repo,
            tree_sha: ref,
            recursive: 'true'
        });
        if (!tree.tree) {
            return structure;
        }
        const extensions = new Set();
        const folders = new Set();
        for (const item of tree.tree) {
            // Skip ignored patterns
            if (shouldIgnorePath(item.path)) {
                continue;
            }
            if (item.type === 'blob') {
                structure.files.push(item.path);
                // Track root files
                if (!item.path.includes('/')) {
                    structure.rootFiles.push(item.path);
                }
                // Extract extension
                const ext = item.path.split('.').pop();
                if (ext && ext !== item.path) {
                    extensions.add(`.${ext}`);
                }
                // Load package.json if found
                if (item.path === 'package.json') {
                    try {
                        const { data: file } = await octokit_1.octokit.repos.getContent({
                            owner,
                            repo,
                            path: 'package.json',
                            ref
                        });
                        if (!Array.isArray(file) && file.type === 'file' && file.content) {
                            structure.packageJson = JSON.parse(Buffer.from(file.content, 'base64').toString());
                            structure.frameworkHints = detectFrameworkHints(structure.packageJson);
                        }
                    }
                    catch (e) {
                        // Ignore package.json parse errors
                    }
                }
            }
            else if (item.type === 'tree') {
                folders.add(item.path);
            }
        }
        structure.extensions = Array.from(extensions);
        structure.folders = Array.from(folders).slice(0, 100); // Limit folders
    }
    catch (error) {
        console.error('Error mapping repository structure:', error.message);
    }
    return structure;
};
exports.mapRepositoryStructure = mapRepositoryStructure;
/**
 * Detect framework from package.json dependencies
 */
const detectFrameworkHints = (packageJson) => {
    const hints = [];
    const deps = {
        ...packageJson.dependencies,
        ...packageJson.devDependencies
    };
    if (deps.react)
        hints.push('React');
    if (deps.next)
        hints.push('Next.js');
    if (deps.vue)
        hints.push('Vue');
    if (deps.angular || deps['@angular/core'])
        hints.push('Angular');
    if (deps.express)
        hints.push('Express');
    if (deps['@nestjs/core'] || deps.nestjs)
        hints.push('NestJS');
    if (deps.fastify)
        hints.push('Fastify');
    if (deps.django || deps['djangorestframework'])
        hints.push('Django');
    if (deps.flask)
        hints.push('Flask');
    if (deps.rails)
        hints.push('Rails');
    if (deps['@prisma/client'] || deps.prisma)
        hints.push('Prisma');
    if (deps.typeorm)
        hints.push('TypeORM');
    if (deps.mongoose)
        hints.push('Mongoose');
    if (deps.sequelize)
        hints.push('Sequelize');
    if (deps.drizzle)
        hints.push('Drizzle');
    if (deps.postgres || deps.pg)
        hints.push('PostgreSQL');
    if (deps.redis)
        hints.push('Redis');
    if (deps.mongodb || deps.mongoose)
        hints.push('MongoDB');
    return hints;
};
/**
 * Check if a path should be ignored
 */
const shouldIgnorePath = (path) => {
    // Security check
    for (const pattern of exports.SENSITIVE_FILE_PATTERNS) {
        if (pattern.test(path)) {
            return true;
        }
    }
    // Standard ignores
    for (const pattern of exports.IGNORED_PATTERNS) {
        if (pattern.test(path)) {
            return true;
        }
    }
    return false;
};
// =============================================================================
// STAGE 2: RELEVANT FILE PREDICTION
// =============================================================================
/**
 * Use LLM to predict relevant files based on issue and repository structure
 */
const predictRelevantFiles = async (issueTitle, issueBody, structure, bot, limits) => {
    try {
        // Build context for LLM
        const structureSummary = buildStructureSummary(structure);
        const prompt = `You are an expert code reviewer. Given a GitHub issue and repository structure, identify the most relevant files for implementing a solution.

ISSUE:
Title: ${issueTitle}
Body: ${issueBody}

REPOSITORY STRUCTURE:
${structureSummary}

FRAMEWORKS: ${structure.frameworkHints.join(', ') || 'Unknown'}

TASK:
Identify the most relevant files for this issue. Return a JSON array with:
- path: file path
- confidence: "high" | "medium" | "low"
- reasoning: brief explanation

Prioritize:
1. Files directly related to the issue
2. Core implementation files
3. Configuration/routing files
4. Test files (if relevant)

Limit to ${limits.maxFiles} files maximum.

Return ONLY valid JSON array, no markdown formatting.`;
        const [response] = await bot.chat(prompt, {});
        // Parse response
        const predictions = parseLLMPredictions(response);
        // Apply limits
        return predictions.slice(0, limits.maxFiles);
    }
    catch (error) {
        console.error('Error predicting relevant files:', error.message);
        return [];
    }
};
exports.predictRelevantFiles = predictRelevantFiles;
/**
 * Build concise summary of repository structure
 */
const buildStructureSummary = (structure) => {
    const lines = [];
    lines.push(`Total files: ${structure.files.length}`);
    lines.push(`Extensions: ${structure.extensions.slice(0, 10).join(', ')}`);
    lines.push(`Main folders: ${structure.folders.slice(0, 15).join(', ')}`);
    if (structure.rootFiles.length > 0) {
        lines.push(`Root files: ${structure.rootFiles.join(', ')}`);
    }
    return lines.join('\n');
};
/**
 * Parse LLM predictions from response
 */
const parseLLMPredictions = (response) => {
    try {
        // Try to extract JSON from response
        const jsonMatch = response.match(/\[[\s\S]*\]/);
        if (!jsonMatch) {
            return [];
        }
        const parsed = JSON.parse(jsonMatch[0]);
        return Array.isArray(parsed) ? parsed : [];
    }
    catch (error) {
        console.error('Error parsing LLM predictions:', error);
        return [];
    }
};
// =============================================================================
// STAGE 3: SELECTIVE FILE RETRIEVAL
// =============================================================================
/**
 * Retrieve file contents with hard limits
 */
const retrieveFiles = async (predictions, owner, repo, ref, limits) => {
    const retrievedFiles = [];
    let totalChars = 0;
    // Sort by confidence (high first)
    const sorted = predictions.sort((a, b) => {
        const confidenceOrder = { high: 0, medium: 1, low: 2 };
        return confidenceOrder[a.confidence] - confidenceOrder[b.confidence];
    });
    for (const prediction of sorted) {
        // Check limits
        if (retrievedFiles.length >= limits.maxFiles) {
            console.log(`Reached max files limit: ${limits.maxFiles}`);
            break;
        }
        if (totalChars >= limits.maxChars) {
            console.log(`Reached max chars limit: ${limits.maxChars}`);
            break;
        }
        try {
            const { data: file } = await octokit_1.octokit.repos.getContent({
                owner,
                repo,
                path: prediction.path,
                ref
            });
            if (Array.isArray(file) || file.type !== 'file' || !file.content) {
                continue;
            }
            const content = Buffer.from(file.content, 'base64').toString();
            const size = content.length;
            // Check if adding this file would exceed char limit
            if (totalChars + size > limits.maxChars) {
                // Truncate if needed
                const remainingChars = limits.maxChars - totalChars;
                if (remainingChars > 1000) {
                    retrievedFiles.push({
                        path: prediction.path,
                        content: content.substring(0, remainingChars),
                        size: remainingChars
                    });
                    totalChars = limits.maxChars;
                }
                break;
            }
            retrievedFiles.push({
                path: prediction.path,
                content,
                size
            });
            totalChars += size;
        }
        catch (error) {
            console.error(`Error retrieving file ${prediction.path}:`, error.message);
        }
    }
    return retrievedFiles;
};
exports.retrieveFiles = retrieveFiles;
// =============================================================================
// STAGE 4: CONTEXT EXPANSION
// =============================================================================
/**
 * Expand context by analyzing imports and dependencies
 */
const expandContext = async (files, owner, repo, ref, limits, structure) => {
    if (!limits.enableContextExpansion) {
        return files;
    }
    const expandedFiles = [...files];
    const importedPaths = new Set();
    // Extract imports from retrieved files
    for (const file of files) {
        const imports = extractImports(file.content, file.path);
        for (const imp of imports) {
            importedPaths.add(imp);
        }
    }
    // Try to resolve and retrieve imported files
    for (const importPath of Array.from(importedPaths).slice(0, 5)) {
        if (expandedFiles.length >= limits.maxFiles)
            break;
        const resolvedPath = resolveImportPath(importPath, structure);
        if (!resolvedPath)
            continue;
        try {
            const { data: file } = await octokit_1.octokit.repos.getContent({
                owner,
                repo,
                path: resolvedPath,
                ref
            });
            if (!Array.isArray(file) && file.type === 'file' && file.content) {
                const content = Buffer.from(file.content, 'base64').toString();
                expandedFiles.push({
                    path: resolvedPath,
                    content,
                    size: content.length
                });
            }
        }
        catch (error) {
            // File not found or inaccessible, skip
        }
    }
    return expandedFiles;
};
exports.expandContext = expandContext;
/**
 * Extract import statements from file content
 */
const extractImports = (content, filePath) => {
    const imports = [];
    const lines = content.split('\n');
    for (const line of lines) {
        // TypeScript/JavaScript imports
        const importMatch = line.match(/import.*from ['"]([^'"]+)['"]/);
        if (importMatch) {
            imports.push(importMatch[1]);
        }
        // Python imports
        const pythonMatch = line.match(/^(?:from|import)\s+(\S+)/);
        if (pythonMatch) {
            imports.push(pythonMatch[1]);
        }
        // Ruby requires
        const rubyMatch = line.match(/require\s+['"]([^'"]+)['"]/);
        if (rubyMatch) {
            imports.push(rubyMatch[1]);
        }
    }
    return imports;
};
/**
 * Resolve import path to actual file path
 */
const resolveImportPath = (importPath, structure) => {
    // Handle relative imports
    if (importPath.startsWith('./') || importPath.startsWith('../')) {
        return importPath;
    }
    // Handle absolute imports (check against known files)
    const candidates = structure.files.filter(f => f.endsWith(importPath) ||
        f.endsWith(`${importPath}.ts`) ||
        f.endsWith(`${importPath}.js`) ||
        f.endsWith(`${importPath}.tsx`) ||
        f.endsWith(`${importPath}.jsx`));
    return candidates[0] || null;
};
// =============================================================================
// STAGE 5: IMPLEMENTATION PLAN GENERATION
// =============================================================================
/**
 * Generate implementation plan using LLM
 */
const generateImplementationPlan = async (issueTitle, issueBody, files, structure, bot, limits) => {
    try {
        // Build context
        const filesContext = buildFilesContext(files);
        const structureSummary = buildStructureSummary(structure);
        const prompt = `You are a senior software engineer. Generate an implementation plan for the following issue.

ISSUE:
Title: ${issueTitle}
Body: ${issueBody}

REPOSITORY CONTEXT:
Frameworks: ${structure.frameworkHints.join(', ') || 'Unknown'}
${structureSummary}

RELEVANT FILES:
${filesContext}

TASK:
Generate a structured implementation plan. Return a JSON object with:
- complexity: "Low" | "Medium" | "High"
- estimatedScope: { filesAffected: number, effort: string (e.g., "2-4 hours"), riskLevel: string (e.g., "Low/Medium/High") }
- understanding: short explanation of the issue and affected systems
- relevantAreas: array of relevant systems/files/modules
- phases: array of { title, purpose, tasks: [], risks: [] } (max ${limits.maxPhases} phases)
- testingChecklist: array of test items
- aiPrompts: array of SHORT practical coding prompts (1-2 sentences each)

Guidelines:
- Be specific and actionable
- Focus on practical implementation steps
- Include edge cases and risks
- Keep AI prompts concise and practical
- For small issues, use compact plans
- For large issues, split into phases
- Avoid generic filler or fake certainty

Return ONLY valid JSON, no markdown formatting.`;
        // CRITICAL: Log final prompt size before sending to AI
        console.log('FINAL_PROMPT_SIZE', {
            chars: prompt.length,
            kb: prompt.length / 1024,
            tokens: prompt.length / 4, // Rough estimate
            fileCount: files.length
        });
        const [response] = await bot.chat(prompt, {});
        const plan = parseImplementationPlan(response, files);
        // Ensure AI prompts are short
        plan.aiPrompts = plan.aiPrompts.map(p => p.length > 200 ? p.substring(0, 200) + '...' : p);
        return plan;
    }
    catch (error) {
        console.error('Error generating implementation plan:', error.message);
        return getFallbackPlan(issueTitle, issueBody);
    }
};
exports.generateImplementationPlan = generateImplementationPlan;
/**
 * Build context from retrieved files
 */
const buildFilesContext = (files) => {
    const contexts = [];
    let totalChars = 0;
    for (const file of files) {
        const preview = file.content.length > 500
            ? file.content.substring(0, 500) + '\n... (truncated)'
            : file.content;
        contexts.push(`### ${file.path}\n\`\`\`\n${preview}\n\`\`\``);
        totalChars += preview.length;
    }
    // CRITICAL: Log the total context size to detect hidden bloat
    console.log('BUILT_FILES_CONTEXT', {
        fileCount: files.length,
        totalChars,
        totalKB: totalChars / 1024,
        avgCharsPerFile: Math.round(totalChars / files.length)
    });
    return contexts.join('\n\n');
};
/**
 * Parse implementation plan from LLM response
 */
const parseImplementationPlan = (response, files) => {
    try {
        const jsonMatch = response.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
            throw new Error('No JSON found in response');
        }
        const parsed = JSON.parse(jsonMatch[0]);
        // Validate and fill defaults
        return {
            complexity: parsed.complexity || 'Medium',
            estimatedScope: parsed.estimatedScope || {
                filesAffected: files.length,
                effort: 'Unknown',
                riskLevel: 'Medium'
            },
            understanding: parsed.understanding || 'Analysis pending',
            relevantAreas: parsed.relevantAreas || [],
            phases: parsed.phases || [],
            testingChecklist: parsed.testingChecklist || [],
            aiPrompts: parsed.aiPrompts || []
        };
    }
    catch (error) {
        console.error('Error parsing implementation plan:', error);
        throw error;
    }
};
/**
 * Fallback plan when LLM fails
 */
const getFallbackPlan = (issueTitle, issueBody) => {
    return {
        complexity: 'Medium',
        estimatedScope: {
            filesAffected: 0,
            effort: 'Unknown',
            riskLevel: 'Medium'
        },
        understanding: `Issue: ${issueTitle}. Manual analysis required.`,
        relevantAreas: [],
        phases: [{
                title: 'Implementation',
                purpose: 'Implement the requested changes',
                tasks: [
                    'Review the issue requirements',
                    'Implement the solution',
                    'Test the changes'
                ],
                risks: [
                    'Unknown complexity',
                    'Potential edge cases'
                ]
            }],
        testingChecklist: [
            'Manual testing required',
            'Verify issue is resolved'
        ],
        aiPrompts: [
            'Review the issue and implement the solution following best practices.'
        ]
    };
};
// =============================================================================
// PLAN FORMATTING
// =============================================================================
/**
 * Format implementation plan as GitHub comment (CodeRabbit-style)
 */
const formatPlanAsComment = (plan) => {
    const lines = [];
    lines.push('# 🧠 Implementation Plan');
    lines.push('');
    // Complexity Badge
    const complexityEmoji = plan.complexity === 'Low' ? '🟢' : plan.complexity === 'Medium' ? '🟡' : '🔴';
    lines.push(`**Complexity:** ${complexityEmoji} ${plan.complexity}`);
    lines.push('');
    // Estimated Scope
    lines.push('## 📊 Estimated Scope');
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('|--------|-------|');
    lines.push(`| Files Affected | ${plan.estimatedScope.filesAffected} |`);
    lines.push(`| Effort | ${plan.estimatedScope.effort} |`);
    lines.push(`| Risk Level | ${plan.estimatedScope.riskLevel} |`);
    lines.push('');
    // Understanding
    lines.push('## 🎯 Understanding');
    lines.push('');
    lines.push(plan.understanding);
    lines.push('');
    // Relevant Areas
    if (plan.relevantAreas.length > 0) {
        lines.push('## 📁 Relevant Areas');
        lines.push('');
        for (const area of plan.relevantAreas) {
            lines.push(`- \`${area}\``);
        }
        lines.push('');
    }
    // Phases
    for (const phase of plan.phases) {
        lines.push(`## 📋 Phase — ${phase.title}`);
        lines.push('');
        lines.push(`**Purpose:** ${phase.purpose}`);
        lines.push('');
        if (phase.tasks.length > 0) {
            lines.push('**Tasks:**');
            for (const task of phase.tasks) {
                lines.push(`- ${task}`);
            }
            lines.push('');
        }
        if (phase.risks.length > 0) {
            lines.push('**Risks:**');
            for (const risk of phase.risks) {
                lines.push(`- ⚠️ ${risk}`);
            }
            lines.push('');
        }
    }
    // Testing Checklist
    if (plan.testingChecklist.length > 0) {
        lines.push('## ✅ Testing Checklist');
        lines.push('');
        for (const item of plan.testingChecklist) {
            lines.push(`- [ ] ${item}`);
        }
        lines.push('');
    }
    // AI Prompts
    if (plan.aiPrompts.length > 0) {
        lines.push('## 🤖 Suggested AI Prompts');
        lines.push('');
        for (let i = 0; i < plan.aiPrompts.length; i++) {
            lines.push(`### Prompt ${i + 1}`);
            lines.push('');
            lines.push('```');
            lines.push(plan.aiPrompts[i]);
            lines.push('```');
            lines.push('');
        }
    }
    // Footer
    lines.push('---');
    lines.push('');
    lines.push('*Generated by Prix AI - Autonomous Code Planning*');
    const formatted = lines.join('\n');
    console.log('FORMATTER_OUTPUT', { length: formatted.length, phases: plan.phases.length });
    return formatted;
};
exports.formatPlanAsComment = formatPlanAsComment;
const generatePlan = async (options, bot) => {
    const startTime = Date.now();
    const limits = exports.TIER_LIMITS[options.tier];
    const metrics = {
        filesRetrieved: 0,
        tokenEstimate: 0,
        retrievalRounds: 0,
        executionDuration: 0,
        tier: options.tier
    };
    let retryCount = 0;
    const maxRetries = exports.TOKEN_BUDGET.MAX_RETRIES;
    let structure = null;
    try {
        // Detect issue mode for specialized handling
        const issueMode = (0, exports.detectIssueMode)(options.issueTitle, options.issueBody);
        console.log('[ISSUE MODE]', { mode: issueMode, title: options.issueTitle });
        // Stage 1: Repository Mapping
        structure = await (0, exports.mapRepositoryStructure)(options.owner, options.repo, options.ref);
        // Stage 2: Relevant File Prediction (TOKEN OPTIMIZATION: use heuristic for simple issues)
        let filteredPredictions;
        // Check if issue is simple enough for heuristic retrieval (skip expensive LLM)
        const isSimpleIssue = options.issueTitle.length < 120 &&
            structure.files.length < 50 &&
            !options.issueBody.toLowerCase().includes('architecture') &&
            !options.issueBody.toLowerCase().includes('complex');
        if (isSimpleIssue) {
            console.log('[HEURISTIC RETRIEVAL] Using heuristic file selection for simple issue');
            const heuristicPaths = (0, exports.heuristicFileSelection)(options.issueTitle, options.issueBody, structure.files, issueMode);
            filteredPredictions = heuristicPaths.map(path => ({
                path,
                confidence: 'medium',
                reasoning: 'Heuristic selection based on issue keywords'
            }));
        }
        else {
            console.log('[LLM RETRIEVAL] Using AI file selection for complex issue');
            const predictions = await (0, exports.predictRelevantFiles)(options.issueTitle, options.issueBody, structure, bot, limits);
            filteredPredictions = predictions.slice(0, exports.TOKEN_BUDGET.MAX_RETRIEVED_FILES);
        }
        // Stage 3: Selective File Retrieval with Hallucination Protection
        let files = [];
        for (const prediction of filteredPredictions) {
            // Validate file exists in tree before retrieval
            if (!(0, exports.validateFileExistsInTree)(prediction.path, structure.files)) {
                console.warn('[HALLUCINATION PROTECTION] Skipping non-existent file:', prediction.path);
                continue;
            }
            try {
                const file = await retrieveSingleFile(prediction.path, options.owner, options.repo, options.ref);
                // Truncate content to respect token budget
                if (file.content.length > exports.TOKEN_BUDGET.MAX_FILE_CHARS) {
                    file.content = file.content.substring(0, exports.TOKEN_BUDGET.MAX_FILE_CHARS) + '\n... [truncated]';
                }
                files.push(file);
                metrics.filesRetrieved++;
                if (files.length >= exports.TOKEN_BUDGET.MAX_RETRIEVED_FILES)
                    break;
            }
            catch (err) {
                console.warn('[FILE RETRIEVAL ERROR]', { path: prediction.path, error: err.message });
            }
        }
        metrics.retrievalRounds = 1;
        // Stage 4: Generate Semantic Summaries instead of full content dumps
        const fileSummaries = [];
        for (const file of files) {
            const summary = await (0, exports.generateFileSummary)(file.content, file.path);
            fileSummaries.push(summary);
        }
        // Estimate tokens from summaries (much more efficient)
        const totalSummaryChars = fileSummaries.reduce((sum, f) => sum + f.summary.length, 0);
        metrics.tokenEstimate = Math.ceil(totalSummaryChars / 4);
        // Stage 5: Generate Agentic Planning Prompt
        const planningPrompt = (0, exports.generateAgenticPlanningPrompt)(options.issueTitle, options.issueBody, fileSummaries, issueMode);
        // Stage 6: Implementation Plan Generation with Retry Protection
        let plan;
        try {
            plan = await generateImplementationPlanWithPrompt(planningPrompt, structure, bot, limits);
        }
        catch (planErr) {
            console.error('[PLAN_GENERATION_RETRY]', { error: planErr.message, stack: planErr.stack, attempt: retryCount + 1 });
            if (retryCount < maxRetries) {
                retryCount++;
                console.warn('[RETRY] Retrying plan generation', { attempt: retryCount });
                // Use compact fallback on retry
                const relevantFilePaths = fileSummaries.map(f => f.path);
                const fallbackContent = (0, exports.generateCompactFallback)(options.issueTitle, relevantFilePaths, issueMode);
                plan = parseFallbackPlan(fallbackContent);
            }
            else {
                // Final fallback
                console.error('[PLAN GENERATION FAILED] Using compact fallback');
                const relevantFilePaths = fileSummaries.map(f => f.path);
                const fallbackContent = (0, exports.generateCompactFallback)(options.issueTitle, relevantFilePaths, issueMode);
                plan = parseFallbackPlan(fallbackContent);
            }
        }
        metrics.executionDuration = Date.now() - startTime;
        return { plan, metrics };
    }
    catch (error) {
        metrics.executionDuration = Date.now() - startTime;
        console.error('[PLAN GENERATION ERROR]', { error: error.message, stack: error.stack });
        // Final fallback on any error - use generic file list if structure not available
        const relevantFilePaths = structure?.files?.slice(0, 5) || ['src/', 'components/', 'lib/'];
        const issueMode = (0, exports.detectIssueMode)(options.issueTitle, options.issueBody);
        const fallbackContent = (0, exports.generateCompactFallback)(options.issueTitle, relevantFilePaths, issueMode);
        const plan = parseFallbackPlan(fallbackContent);
        return { plan, metrics };
    }
};
exports.generatePlan = generatePlan;
// =============================================================================
// HELPER: Generate Implementation Plan with Agentic Prompt
// =============================================================================
const generateImplementationPlanWithPrompt = async (prompt, structure, bot, limits) => {
    const [response] = await bot.chat(prompt, {});
    // CRITICAL: Log raw AI response before any processing
    console.log('RAW_AI_RESPONSE', { length: response.length, preview: response.substring(0, 500) });
    console.log('RAW_RESPONSE_FULL', response);
    // Parse the LLM response into ImplementationPlan
    const plan = parsePlanResponse(response);
    console.log('PARSED_PLAN', { phases: plan.phases.length, understanding: plan.understanding.substring(0, 200) });
    return plan;
};
// =============================================================================
// HELPER: Parse Plan Response
// =============================================================================
const parsePlanResponse = (response) => {
    // Simple parser - in production this would be more sophisticated
    const lines = response.split('\n');
    const plan = {
        complexity: 'Medium',
        estimatedScope: {
            filesAffected: 5,
            effort: 'Medium',
            riskLevel: 'Medium'
        },
        understanding: response.substring(0, 500),
        relevantAreas: [],
        phases: [],
        testingChecklist: [],
        aiPrompts: []
    };
    // Extract relevant areas
    const relevantMatch = response.match(/Relevant Areas:[\s\S]*?(?=\n\n|\n##|$)/i);
    if (relevantMatch) {
        const areaLines = relevantMatch[0].split('\n').filter(l => l.trim().startsWith('-'));
        plan.relevantAreas = areaLines.map(l => l.replace(/^- /, '').trim());
    }
    // Extract phases
    const phaseMatches = response.match(/Phase \d+:?[\s\S]*?(?=Phase \d+:?|$)/gi) || [];
    plan.phases = phaseMatches.map(phase => ({
        title: phase.substring(0, 50),
        purpose: 'Implementation phase',
        tasks: phase.split('\n').filter(l => l.trim().startsWith('-')).map(l => l.replace(/^- /, '').trim()),
        risks: []
    }));
    // Extract testing checklist
    const testMatch = response.match(/Testing:[\s\S]*?(?=\n\n|\n##|$)/i);
    if (testMatch) {
        const testLines = testMatch[0].split('\n').filter(l => l.trim().startsWith('-'));
        plan.testingChecklist = testLines.map(l => l.replace(/^- /, '').trim());
    }
    return plan;
};
// =============================================================================
// HELPER: Parse Fallback Plan
// =============================================================================
const parseFallbackPlan = (fallbackContent) => {
    return {
        complexity: 'Low',
        estimatedScope: {
            filesAffected: 5,
            effort: 'Medium',
            riskLevel: 'Low'
        },
        understanding: fallbackContent,
        relevantAreas: [],
        phases: [{
                title: 'Implementation',
                purpose: 'Execute the suggested tasks',
                tasks: [
                    'Analyze the issue requirements',
                    'Identify necessary code changes',
                    'Update affected files',
                    'Test the implementation'
                ],
                risks: ['Potential for regressions', 'Breaking changes in dependencies']
            }],
        testingChecklist: [
            'Verify the fix works as expected',
            'Check for regressions',
            'Test edge cases'
        ],
        aiPrompts: [
            'Help me implement the changes described in the issue',
            'Review my implementation for any issues'
        ]
    };
};
// =============================================================================
// HELPER: Retrieve Single File
// =============================================================================
const retrieveSingleFile = async (path, owner, repo, ref) => {
    const { data } = await octokit_1.octokit.repos.getContent({
        owner,
        repo,
        path,
        ref
    });
    const content = Buffer.from(data.content, 'base64').toString('utf-8');
    return {
        path,
        content,
        size: content.length
    };
};
//# sourceMappingURL=issue-planner.js.map