"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Commenter = exports.COMMIT_ID_END_TAG = exports.COMMIT_ID_START_TAG = exports.SHORT_SUMMARY_END_TAG = exports.SHORT_SUMMARY_START_TAG = exports.RAW_SUMMARY_END_TAG = exports.RAW_SUMMARY_START_TAG = exports.DESCRIPTION_END_TAG = exports.DESCRIPTION_START_TAG = exports.IN_PROGRESS_END_TAG = exports.IN_PROGRESS_START_TAG = exports.SUMMARIZE_TAG = exports.COMMENT_REPLY_TAG = exports.PRIX_FOOTER = exports.getReviewDuration = exports.startReviewTimer = exports.COMMENT_TAG = exports.COMMENT_GREETING = exports.ISSUE_ICON = exports.sanitizeText = exports.setCommenterContext = exports.repo = exports.context = void 0;
// Removed @actions imports for Probot migration
const info = console.log;
const warning = console.warn;
const getInput = (name) => process.env[name.toUpperCase()] || '';
const octokit_1 = require("./octokit");
<<<<<<< HEAD
const text_normalizer_1 = require("./text-normalizer");
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
const context_1 = require("./context");
exports.context = new Proxy({}, {
    get(target, prop) {
        return (context_1.als.getStore()?.probotContext)[prop];
    }
});
exports.repo = new Proxy({}, {
    get(target, prop) {
        return (context_1.als.getStore()?.repo)[prop];
    }
});
const setCommenterContext = (newContext) => {
    // context and repo are now Proxies
};
exports.setCommenterContext = setCommenterContext;
/**
 * PART 1: UTF-8 sanitize function - Remove invalid characters
 * Prevents character from appearing in UI
 */
const sanitizeText = (str) => {
    if (!str)
        return '';
    // Remove control chars except tab/newline, replace unknown chars
    return str
        .replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F-\x9F]/g, '')
        .replace(/\uFFFD/g, '⚠️');
};
exports.sanitizeText = sanitizeText;
// Hardcoded emoji for consistent rendering
exports.ISSUE_ICON = '⚠️';
exports.COMMENT_GREETING = `## 🤖 PRIX AI Review`;
exports.COMMENT_TAG = '<!-- This is an auto-generated comment by PRIX AI -->';
// Review timing tracking
let reviewStartTime = null;
const startReviewTimer = () => {
    reviewStartTime = Date.now();
};
exports.startReviewTimer = startReviewTimer;
const getReviewDuration = () => {
    if (!reviewStartTime)
        return '0s';
    const duration = Math.round((Date.now() - reviewStartTime) / 1000);
    return duration < 60
        ? `${duration}s`
        : `${Math.floor(duration / 60)}m ${duration % 60}s`;
};
exports.getReviewDuration = getReviewDuration;
exports.PRIX_FOOTER = `---

💡 Fixed or reviewed by **PRIX AI**  
🚀 https://prixai.xyz`;
exports.COMMENT_REPLY_TAG = '<!-- This is an auto-generated reply by PRIX AI -->';
exports.SUMMARIZE_TAG = '<!-- This is an auto-generated comment: summarize by PRIX AI -->';
exports.IN_PROGRESS_START_TAG = '<!-- This is an auto-generated comment: summarize review in progress by PRIX AI -->';
exports.IN_PROGRESS_END_TAG = '<!-- end of auto-generated comment: summarize review in progress by PRIX AI -->';
exports.DESCRIPTION_START_TAG = '<!-- This is an auto-generated comment: release notes by PRIX AI -->';
exports.DESCRIPTION_END_TAG = '<!-- end of auto-generated comment: release notes by PRIX AI -->';
exports.RAW_SUMMARY_START_TAG = `<!-- This is an auto-generated comment: raw summary by PRIX AI -->
<!--
`;
exports.RAW_SUMMARY_END_TAG = `-->
<!-- end of auto-generated comment: raw summary by PRIX AI -->`;
exports.SHORT_SUMMARY_START_TAG = `<!-- This is an auto-generated comment: short summary by PRIX AI -->
<!--
`;
exports.SHORT_SUMMARY_END_TAG = `-->
<!-- end of auto-generated comment: short summary by PRIX AI -->`;
exports.COMMIT_ID_START_TAG = '<!-- commit_ids_reviewed_start -->';
exports.COMMIT_ID_END_TAG = '<!-- commit_ids_reviewed_end -->';
class Commenter {
    // Track commits we've reviewed to prevent duplicate comments
    reviewedCommits = new Set();
    /**
     * Check if we've already reviewed this commit to prevent duplicates
     */
    async hasReviewedCommit(pullNumber, commitId) {
        if (this.reviewedCommits.has(commitId)) {
            return true;
        }
        // Check GitHub for existing bot reviews on this commit
        try {
            const reviews = await octokit_1.octokit.pulls.listReviews({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                pull_number: pullNumber
            });
            const botReviewOnCommit = reviews.data.find((r) => r.user?.login?.includes('bot') &&
                r.body?.includes(exports.COMMENT_TAG) &&
                r.body?.includes(commitId.substring(0, 7)));
            if (botReviewOnCommit) {
                this.reviewedCommits.add(commitId);
                return true;
            }
        }
        catch (e) {
            warning(`Failed to check existing reviews: ${e}`);
        }
        return false;
    }
    /**
     * @param mode Can be "create", "replace". Default is "replace".
     */
    async comment(message, tag, mode) {
        let target;
        if (exports.context.payload.pull_request != null) {
            target = exports.context.payload.pull_request.number;
        }
        else if (exports.context.payload.issue != null) {
            target = exports.context.payload.issue.number;
        }
        else {
            warning('Skipped: context.payload.pull_request and context.payload.issue are both null');
            return;
        }
        if (!tag) {
            tag = exports.COMMENT_TAG;
        }
        const body = `${exports.COMMENT_GREETING}

${message}

${exports.PRIX_FOOTER}

${tag}`;
        if (mode === 'create') {
            await this.create(body, target);
        }
        else if (mode === 'replace') {
            await this.replace(body, tag, target);
        }
        else {
            warning(`Unknown mode: ${mode}, use "replace" instead`);
            await this.replace(body, tag, target);
        }
    }
    getContentWithinTags(content, startTag, endTag) {
        const start = content.indexOf(startTag);
        const end = content.indexOf(endTag);
        if (start >= 0 && end >= 0) {
            return content.slice(start + startTag.length, end);
        }
        return '';
    }
    removeContentWithinTags(content, startTag, endTag) {
        const start = content.indexOf(startTag);
        const end = content.lastIndexOf(endTag);
        if (start >= 0 && end >= 0) {
            return content.slice(0, start) + content.slice(end + endTag.length);
        }
        return content;
    }
    getRawSummary(summary) {
        return this.getContentWithinTags(summary, exports.RAW_SUMMARY_START_TAG, exports.RAW_SUMMARY_END_TAG);
    }
    getShortSummary(summary) {
        return this.getContentWithinTags(summary, exports.SHORT_SUMMARY_START_TAG, exports.SHORT_SUMMARY_END_TAG);
    }
    getDescription(description) {
        return this.removeContentWithinTags(description, exports.DESCRIPTION_START_TAG, exports.DESCRIPTION_END_TAG);
    }
    getReleaseNotes(description) {
        const releaseNotes = this.getContentWithinTags(description, exports.DESCRIPTION_START_TAG, exports.DESCRIPTION_END_TAG);
        return releaseNotes.replace(/(^|\n)> .*/g, '');
    }
    async updateDescription(pullNumber, message) {
        // add this response to the description field of the PR as release notes by looking
        // for the tag (marker)
        try {
            // get latest description from PR
            const pr = await octokit_1.octokit.pulls.get({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                pull_number: pullNumber
            });
            let body = '';
            if (pr.data.body) {
                body = pr.data.body;
            }
            const description = this.getDescription(body);
            const messageClean = this.removeContentWithinTags(message, exports.DESCRIPTION_START_TAG, exports.DESCRIPTION_END_TAG);
            const newDescription = `${description}\n${exports.DESCRIPTION_START_TAG}\n${messageClean}\n${exports.DESCRIPTION_END_TAG}`;
            await octokit_1.octokit.pulls.update({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                pull_number: pullNumber,
                body: newDescription
            });
        }
        catch (e) {
            warning(`Failed to get PR: ${e}, skipping adding release notes to description.`);
        }
    }
    reviewCommentsBuffer = [];
    // Track user action signals for analytics
    promptShownCount = 0;
    fixGeneratedCount = 0;
    /**
     * Get analytics for user actions (for future use)
     */
    getAnalytics() {
        return {
            promptsShown: this.promptShownCount,
            fixesGenerated: this.fixGeneratedCount
        };
    }
    async bufferReviewComment(path, startLine, endLine, message, astValid, remedy, validationConfidence, originalCode) {
        // QUALITY FILTER: Skip low-confidence comments
        if (validationConfidence === 'failed' && !remedy) {
            info(`Skipping low-confidence comment for ${path}:${startLine}`);
            return;
        }
        // Parse "[LEVEL] | [TYPE] - description" format
        const levelTypeRegex = /^(\w+)\s*\|\s*(\w+)\s*-?\s*(.+)$/s;
        const match = message.match(levelTypeRegex);
        let level = 'minor';
        let type = 'issue';
        let description = message;
        let severityEmoji = '⚠️';
        let severityLabel = 'Minor';
        if (match != null) {
            level = match[1].toLowerCase();
            type = match[2];
            description = match[3].trim();
            if (level === 'critical') {
                severityEmoji = '🔴';
                severityLabel = 'Critical';
            }
            else if (level === 'major') {
                severityEmoji = '🟠';
                severityLabel = 'Major';
            }
            else if (level === 'minor') {
                severityEmoji = '🟡';
                severityLabel = 'Minor';
            }
            else if (level === 'info') {
                severityEmoji = '🔵';
                severityLabel = 'Info';
            }
        }
        // Extract function name and variable names for context
        const functionName = this.extractFunctionName(description, remedy);
        const context = this.extractCodeContext(description, remedy, type);
<<<<<<< HEAD
        // Clean up description using consolidated normalizer
        let cleanDescription = (0, text_normalizer_1.normalizeReviewLanguage)(description);
        cleanDescription = (0, text_normalizer_1.stripMarkdown)(cleanDescription);
        cleanDescription = cleanDescription.replace(/confidence\s*:\s*(high|medium|low)/gi, '').trim();
=======
        // Clean up description
        let cleanDescription = description
            .replace(/```[\s\S]*?```/g, '')
            .replace(/\*\*/g, '')
            .replace(/confidence\s*:\s*(high|medium|low)/gi, '')
            .replace(/may cause (unexpected )?issues?/gi, '')
            .replace(/may cause (unexpected )?behavior/gi, '')
            .replace(/may cause (unexpected )?problems?/gi, '')
            .replace(/could lead to/gi, 'leads to')
            .replace(/might lead to/gi, 'leads to')
            .replace(/however,?\s*/gi, '')
            .replace(/in this specific case,?\s*/gi, '')
            .replace(/please note,?\s*/gi, '')
            .replace(/it's recommended that\s*/gi, '')
            .replace(/it is recommended that\s*/gi, '')
            .replace(/consider\s+/gi, '')
            .replace(/suggested to\s+/gi, '')
            .trim();
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        if (!cleanDescription) {
            cleanDescription = description.replace(/```[\s\S]*?```/g, '').trim();
        }
        // Generate issue title (italic, specific) - FIX 1: Clean header
        const issueTitle = this.generateIssueTitle(cleanDescription, type, functionName, path);
        // Generate short description (1-2 lines, no may/might)
        const shortDesc = this.generateShortDescriptionV2(cleanDescription, type, path, functionName, context);
        // Format confidence (High/Medium/Low)
        const confidence = this.mapConfidence(level, astValid, validationConfidence);
        // PART 1: Format the fix diff - use hardcoded emoji, sanitize text
        // PART 2: Always show remedy if it exists and is not empty
        const hasValidRemedy = remedy && remedy.trim().length > 0;
        const fixDiff = hasValidRemedy
            ? this.generateMinimalDiff(originalCode || '', remedy)
            : '';
        if (hasValidRemedy) {
            this.fixGeneratedCount++;
        }
        // Generate AI prompt (track for analytics)
        const aiPromptSection = this.generateEliteAIPrompt(path, functionName, context, type, remedy);
        if (aiPromptSection) {
            this.promptShownCount++;
        }
        // Build validation section
        const validationSection = this.formatValidationCompact(astValid, remedy, validationConfidence);
        // FIX 1: Get severity color and emoji
        const severityColor = (lvl) => {
            if (lvl === 'critical')
                return '🔴 Critical';
            if (lvl === 'major')
                return '🟠 Major';
            if (lvl === 'minor')
                return '🟡 Minor';
            return '🟢 Info';
        };
        const issueTypeLabel = this.getIssueTypeLabel(type, level);
        // PART 1: Sanitize all text content
        const sanitizedTitle = (0, exports.sanitizeText)(issueTitle);
        const sanitizedDesc = (0, exports.sanitizeText)(shortDesc);
        const sanitizedConfidence = (0, exports.sanitizeText)(confidence);
        const sanitizedFixDiff = fixDiff ? (0, exports.sanitizeText)(fixDiff) : '';
        // PART 2 & 3: Reordered structure - Always show Suggested Fix if remedy exists
        // PART 3: Only show Why this matters if impact is specific (not generic)
        const impactText = this.generateCleanImpact(type, level, context);
        const hasSpecificImpact = impactText && !impactText.includes('Code quality: can be improved');
        const formattedMessage = `${exports.COMMENT_GREETING}

${severityEmoji} ${issueTypeLabel} | ${severityColor(level)}

*${sanitizedTitle}*

${sanitizedDesc}

**Confidence:** ${sanitizedConfidence}

---
${hasSpecificImpact
            ? `
### 💡 Why this matters

${impactText}

---
`
            : ''}
${remedy
            ? `<details>
<summary>🛠 Suggested Fix</summary>

\`\`\`diff
${sanitizedFixDiff}
\`\`\`

</details>

---
`
            : ''}
${aiPromptSection
            ? `<details>
<summary>🤖 Prompt for AI</summary>

${aiPromptSection
                .replace(/<details>\n<summary>.*?<\/summary>\n\n|\n<\/details>/g, '')
                .trim()}

</details>

---

`
            : ''}${validationSection
            ? `<details>
<summary>⚙️ Validation</summary>

${validationSection}

</details>

`
            : ''}${exports.PRIX_FOOTER}

${exports.COMMENT_TAG}`;
        // Map severity to priority number for sorting
        const priorityMap = {
            critical: 1,
            major: 2,
            minor: 3,
            info: 4
        };
        this.reviewCommentsBuffer.push({
            path,
            startLine,
            endLine,
            message: formattedMessage,
            priority: priorityMap[level] || 3
        });
    }
    /**
     * Generate WOW factor insight for meaningful issues
     */
    generateInsight(type, level, context, description) {
        // Only add insight for meaningful issues (critical/major)
        if (level !== 'critical' && level !== 'major') {
            return '';
        }
        const varRef = context.variableName
            ? `\`${context.variableName}\``
            : 'this value';
        // Pattern-specific insights that create "wow" moments
        const insights = {
            mutation: `⚠️ This can silently corrupt shared state if ${varRef} is reused elsewhere. `,
            async: `⚠️ Race conditions here are hard to reproduce and debug in production. `,
            'null-safety': `⚠️ This will crash at runtime when ${varRef} is undefined. `,
            security: `⚠️ Security issues like this are often exploited in supply chain attacks. `,
            performance: `⚠️ Performance bottlenecks here compound under load and affect all users. `
        };
        const pattern = context.pattern || type.toLowerCase();
        return insights[pattern] || '';
    }
    /**
     * Extract function name from description or remedy
     */
    extractFunctionName(description, remedy) {
        // Try to find function name in description
        const funcMatch = description.match(/function\s+(\w+)|(\w+)\s*\(|`(\w+)`/);
        if (funcMatch) {
            return funcMatch[1] || funcMatch[2] || funcMatch[3];
        }
        // Try remedy
        if (remedy) {
            const remedyMatch = remedy.match(/function\s+(\w+)|(\w+)\s*\(/);
            if (remedyMatch) {
                return remedyMatch[1] || remedyMatch[2];
            }
        }
        return '';
    }
    /**
     * Generate specific, actionable explanation
     */
    generateSpecificExplanation(description, type, path, functionName) {
        // Clean up weak phrases
<<<<<<< HEAD
        let cleaned = (0, text_normalizer_1.normalizeReviewLanguage)(description);
=======
        let cleaned = description
            .replace(/inconsistent indentation/gi, 'incorrect indentation')
            .replace(/seems to be/gi, 'is')
            .replace(/appears to be/gi, 'is')
            .replace(/might be/gi, 'is')
            .replace(/could be/gi, 'is')
            .replace(/however,?\s*/gi, '')
            .replace(/in this specific case,?\s*/gi, '')
            .replace(/please note,?\s*/gi, '')
            .replace(/it's recommended that\s*/gi, '')
            .trim();
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        // Make specific enhancements based on patterns
        const contextPrefix = functionName ? `In \`${functionName}\`, ` : '';
        if (/ded\b/i.test(cleaned)) {
            cleaned = `${contextPrefix}the token 'ded' is invalid and causes a syntax error. This is likely a typo.`;
        }
        else if (/mutat/i.test(cleaned) && /object/i.test(cleaned)) {
            cleaned = `${contextPrefix}mutating the original \`user\` object will affect all references to it, potentially causing bugs in other parts of the application.`;
        }
        else if (/mutat/i.test(cleaned)) {
            cleaned = `${contextPrefix}this code mutates the original value directly, which can lead to unintended side effects.`;
        }
        else if (/syntax error/i.test(cleaned)) {
            cleaned = `${contextPrefix}there's a syntax error that will prevent this code from executing.`;
        }
        else if (/undefined/i.test(cleaned) && /variable/i.test(cleaned)) {
            cleaned = `${contextPrefix}this references an undefined variable that will cause a runtime error.`;
        }
        // Ensure first letter is capitalized
        cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
        return cleaned;
    }
    /**
     * Generate "Why this matters" section based on issue type
     */
    generateWhyItMatters(type, level) {
        const reasons = {
            security: '- Can lead to vulnerabilities and exploits\n- May expose sensitive data',
            bug: '- Causes runtime errors or incorrect behavior\n- Can lead to data corruption',
            performance: '- Increases resource usage\n- Can slow down execution significantly',
            mutation: '- Breaks immutability principles\n- Can introduce hidden bugs in dependent code',
            syntax: '- Prevents code from executing\n- Indicates structural problems'
        };
        const key = type.toLowerCase();
        if (reasons[key]) {
            return reasons[key];
        }
        return '- May cause unexpected behavior\n- Could lead to maintenance issues';
    }
    /**
     * Format fix with proper diff view
     */
    formatDiffView(remedy, type) {
        // Clean the remedy
        const cleanFix = remedy
            .replace(/\\ No newline at end of file/g, '')
            .replace(/\bded\b/g, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        // Convert to proper diff format if not already
        const lines = cleanFix.split('\n');
        const diffLines = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('//'))
                continue;
            // If line starts with - or +, keep it
            if (trimmed.startsWith('-') || trimmed.startsWith('+')) {
                diffLines.push(trimmed);
            }
            else if (trimmed.startsWith('@@')) {
                // Keep diff markers
                diffLines.push(trimmed);
            }
            else if (!trimmed.startsWith('```')) {
                // Context lines (unchanged)
                diffLines.push(' ' + trimmed);
            }
        }
        // Build minimal diff
        let diffOutput = diffLines.join('\n');
        // If no diff markers present, format as simple +/-
        if (!diffOutput.includes('-') && !diffOutput.includes('+')) {
            // Assume entire thing is the new code
            diffOutput = cleanFix
                .split('\n')
                .filter(l => l.trim())
                .map(l => `+ ${l}`)
                .join('\n');
        }
        if (!diffOutput.trim()) {
            return '';
        }
        return `<details>
<summary>🛠 View diff</summary>

\`\`\`diff
${diffOutput}
\`\`\`

</details>`;
    }
    /**
     * Generate AI prompt for manual fix
     */
    generateAIPrompt(path, functionName, type, description, remedy) {
        const fileName = path.split('/').pop() || path;
        const funcContext = functionName
            ? `the \`${functionName}\` function`
            : 'this code';
        // Extract key issue
        let issue = type.toLowerCase();
        if (/mutat/i.test(description))
            issue = 'object mutation';
        else if (/syntax/i.test(description))
            issue = 'syntax error';
        else if (/undefined/i.test(description))
            issue = 'undefined reference';
        else if (/security/i.test(description))
            issue = 'security vulnerability';
        // Build concise prompt
        let prompt = `In file \`${fileName}\`, update ${funcContext} to fix the ${issue}. `;
        if (/mutat/i.test(description)) {
            prompt += `Avoid mutating the original object. Create a shallow copy using object/array spreading before making changes.`;
        }
        else if (/syntax/i.test(description)) {
            prompt += `Fix the syntax error by checking for missing brackets, quotes, or semicolons.`;
        }
        else if (/undefined/i.test(description)) {
            prompt += `Initialize the variable before use or add proper null checks.`;
        }
        else {
            prompt += `Ensure the fix handles edge cases and maintains the original functionality.`;
        }
        return `<details>
<summary>� Copy prompt</summary>

\`\`\`
${prompt}
\`\`\`

</details>`;
    }
    /**
     * Format status section with validation info
     */
    formatStatusSection(astValid, remedy) {
        const status = [];
        if (astValid === false) {
            status.push('❌ AST validation failed');
            status.push('🛠 Manual review required');
        }
        else if (astValid === true) {
            status.push('✅ AST validation passed');
            if (remedy) {
                status.push('🤖 Auto-fix available');
            }
        }
        else {
            status.push('⚠️ Validation status unknown');
        }
        if (!remedy) {
            status.push('📝 No automated fix available');
        }
        return `### ⚠️ Status
${status.map(s => `- ${s}`).join('\n')}`;
    }
    /**
     * ELITE: Extract code context (variable names, patterns) for precise explanations
     */
    extractCodeContext(description, remedy, type) {
        const context = {};
        // Extract variable names (common patterns)
        const varPatterns = [
            /variable\s+`?(\w+)`?/i,
            /`?(\w+)`?\s+is\s+undefined/i,
            /mutat(?:ing|e)\s+(?:the\s+)?`?(\w+)`?/i,
            /`?(\w+)`?\s+object/i,
            /original\s+`?(\w+)`?/i
        ];
        for (const pattern of varPatterns) {
            const match = description.match(pattern);
            if (match) {
                context.variableName = match[1];
                break;
            }
        }
        // If not found in description, try remedy
        if (!context.variableName && remedy) {
            const remedyVars = remedy.match(/(?:const|let|var)\s+(\w+)\s*=/) ||
                remedy.match(/(\w+)\s*[=:]/);
            if (remedyVars)
                context.variableName = remedyVars[1];
        }
        // Extract pattern type
        if (/mutat/i.test(description))
            context.pattern = 'mutation';
        else if (/async|await|promise/i.test(description))
            context.pattern = 'async';
        else if (/null|undefined/i.test(description))
            context.pattern = 'null-safety';
        else if (/memory|leak/i.test(description))
            context.pattern = 'memory';
        else if (/performance|slow|inefficient/i.test(description))
            context.pattern = 'performance';
        return context;
    }
    /**
     * ELITE: Generate context-aware, specific explanation without generic language
     */
    generateEliteExplanation(description, type, path, functionName, context) {
        // Clean up weak phrases
<<<<<<< HEAD
        let cleaned = (0, text_normalizer_1.normalizeReviewLanguage)(description);
=======
        let cleaned = description
            .replace(/inconsistent indentation/gi, 'incorrect indentation')
            .replace(/seems to be/gi, 'is')
            .replace(/appears to be/gi, 'is')
            .replace(/might be/gi, 'is')
            .replace(/could be/gi, 'is')
            .replace(/however,?\s*/gi, '')
            .replace(/in this specific case,?\s*/gi, '')
            .replace(/please note,?\s*/gi, '')
            .replace(/it's recommended that\s*/gi, '')
            .replace(/it is recommended that\s*/gi, '')
            .trim();
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        const fileName = path.split('/').pop() || path;
        const funcRef = functionName ? `\`${functionName}\`` : 'this code';
        const varRef = context.variableName
            ? `\`${context.variableName}\``
            : 'the value';
        // Generate specific explanations based on pattern
        if (context.pattern === 'mutation' || /mutat/i.test(cleaned)) {
            cleaned = `In ${funcRef}, ${varRef} is being mutated directly. If this object is reused elsewhere (e.g., in state, cache, or passed to other functions), this change will propagate unexpectedly and cause side effects that are difficult to trace.`;
        }
        else if (/syntax error/i.test(cleaned) || /ded\b/i.test(cleaned)) {
            cleaned = `There's a syntax error in ${funcRef}. The token \`ded\` is invalid JavaScript/TypeScript—this appears to be a typo or incomplete edit that will prevent the code from executing.`;
        }
        else if (context.pattern === 'null-safety' ||
            /undefined/i.test(cleaned)) {
            cleaned = `In ${funcRef}, ${varRef} may be \`undefined\` at runtime. Accessing properties or calling methods on it will throw a TypeError. This needs a null check before use.`;
        }
        else if (context.pattern === 'async' || /async|await/i.test(cleaned)) {
            cleaned = `The async handling in ${funcRef} is incorrect. This will cause promises to resolve unexpectedly or errors to be swallowed, leading to race conditions or silent failures.`;
        }
        else if (cleaned.length < 40 ||
            cleaned.includes('issue') ||
            cleaned.includes('problem')) {
            // Too generic - regenerate with context
            cleaned = `In ${fileName}, ${funcRef} has an issue: ${cleaned.replace(/issue|problem/gi, '').trim() || 'code quality concern'}`;
        }
        // Capitalize first letter
        cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
        return cleaned;
    }
    /**
     * Generate specific impact statement (clean, no emojis)
     */
    generateEliteImpact(type, level, context) {
        const impacts = {
            mutation: {
                critical: `**Data corruption:** Mutated objects in shared state will corrupt application data.\n\n**Silent bugs:** Side effects may not surface immediately, making debugging difficult.`,
                major: `**Unexpected state changes:** Other parts of the app using this object will see unplanned modifications.\n\n**Testing difficulties:** Mutations make unit tests flaky and hard to write.`,
                default: `**Side effects:** Changes to ${context.variableName || 'the object'} will propagate to all references.`
            },
            syntax: {
                critical: `**Runtime crash:** This code will throw a SyntaxError and prevent execution.\n\n**Build failure:** CI/CD pipelines will reject this commit.`,
                default: `**Execution blocked:** The code cannot run until this is fixed.`
            },
            security: {
                critical: `**Vulnerability:** This could be exploited to access unauthorized data.\n\n**Compliance risk:** Security issues may violate SOC2/ISO requirements.`,
                default: `**Security exposure:** This pattern is known to create vulnerabilities.`
            },
            'null-safety': {
                major: `**Runtime crash:** Accessing properties on undefined will throw TypeError.\n\n**User-facing errors:** This will likely trigger error boundaries or crash the UI.`,
                default: `**Defensive coding needed:** Missing null check before property access.`
            }
        };
        const patternImpacts = impacts[context.pattern || type.toLowerCase()];
        if (patternImpacts) {
            return patternImpacts[level] || patternImpacts['default'];
        }
        // Default impact based on severity
        if (level === 'critical') {
            return `**System failure:** This will cause crashes or data loss.\n\n**Production risk:** This should be fixed before deployment.`;
        }
        else if (level === 'major') {
            return `**Bug introduction:** This pattern is known to cause runtime errors.\n\n**Maintainability:** This makes the code harder to understand and modify.`;
        }
        return `**Code quality:** This can be improved for better maintainability.\n\n**Best practice:** Following patterns prevents similar issues.`;
    }
    /**
     * ELITE: Format surgical diff (only changed lines, minimal context)
     */
    formatSurgicalDiff(remedy, type, startLine, endLine) {
        // Clean the remedy
        const cleanFix = remedy
            .replace(/\\ No newline at end of file/g, '')
            .replace(/\bded\b/g, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        // Parse lines and extract diff format
        const lines = cleanFix.split('\n');
        const diffLines = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            if (trimmed.startsWith('//'))
                continue; // Skip comment-only lines
            // Keep diff markers
            if (trimmed.startsWith('-') || trimmed.startsWith('+')) {
                diffLines.push(trimmed);
            }
            else if (trimmed.startsWith('@@')) {
                diffLines.push(trimmed);
            }
            else if (!trimmed.startsWith('```')) {
                // Context lines with space prefix
                diffLines.push(' ' + trimmed);
            }
        }
        // If no diff markers, create them
        if (!diffLines.some(l => l.startsWith('-') || l.startsWith('+'))) {
            // Split into removed and added
            const originalLines = diffLines
                .filter(l => l.includes('= '))
                .map(l => '- ' + l.trim().replace(/^\s*/, ''));
            const newLines = diffLines.map(l => '+ ' + l.trim().replace(/^\s*/, ''));
            if (originalLines.length > 0 && newLines.length > 0) {
                diffLines.length = 0;
                diffLines.push(...originalLines, ...newLines);
            }
            else if (newLines.length > 0) {
                diffLines.length = 0;
                diffLines.push(...newLines);
            }
        }
        // Limit to 10 lines max for readability
        const limitedDiff = diffLines.slice(0, 10);
        if (diffLines.length > 10) {
            limitedDiff.push('// ... (additional changes)');
        }
        if (limitedDiff.length === 0) {
            return '';
        }
        return `<details>
<summary>🛠 View diff</summary>

\`\`\`diff
${limitedDiff.join('\n')}
\`\`\`

</details>`;
    }
    /**
     * Status section with validation confidence (neutral/informative tone)
     */
    formatEliteStatusSection(astValid, remedy, validationConfidence) {
        const status = [];
        if (astValid === true) {
            if (validationConfidence === 'strong') {
                status.push('**Status:** Fully verified (full-file AST check)');
                if (remedy)
                    status.push('**Action:** Auto-fix ready — safe to apply');
            }
            else if (validationConfidence === 'partial') {
                status.push('**Status:** Partially verified (limited context)');
                if (remedy)
                    status.push('**Action:** Review suggested — verify in your codebase');
            }
            else {
                status.push('**Status:** Basic verification passed');
                if (remedy)
                    status.push('**Action:** Review suggested before applying');
            }
        }
        else if (astValid === false) {
            status.push('**Status:** Requires manual review');
            if (remedy)
                status.push('**Action:** Auto-fix not applied (could not be fully verified)');
        }
        else {
            status.push('**Status:** Suggestion provided');
            if (remedy)
                status.push('**Action:** Review recommended before applying');
        }
        if (!remedy) {
            status.push('**Note:** No automated fix available for this issue');
        }
        return status.join('\n\n');
    }
    /**
     * ELITE: Generate precise AI prompt with bullet steps (IDE-ready)
     */
    generateEliteAIPrompt(path, functionName, context, type, remedy) {
        const fileName = path.split('/').pop() || path;
        const funcContext = functionName || 'the affected function';
        const varRef = context.variableName || 'the value';
        // Build precise prompt with bullet steps
        let steps = [];
        if (context.pattern === 'mutation') {
            steps = [
                `Do NOT mutate ${varRef} directly`,
                `Create a shallow copy using \`{ ...${varRef} }\` or \`[...${varRef}]\``,
                `Apply changes to the copy`,
                `Return the new object without modifying the original`
            ];
        }
        else if (context.pattern === 'null-safety') {
            steps = [
                `Add null check for ${varRef} before use`,
                `Use optional chaining (\`?.\`) where appropriate`,
                `Provide fallback behavior for undefined cases`
            ];
        }
        else if (context.pattern === 'async') {
            steps = [
                `Fix async/await usage`,
                `Add try/catch for error handling`,
                `Ensure proper promise resolution`
            ];
        }
        else if (type.toLowerCase().includes('syntax')) {
            steps = [
                `Fix the syntax error`,
                `Check for missing brackets, quotes, or semicolons`,
                `Verify all tokens are valid`
            ];
        }
        else {
            steps = [
                `Fix the ${type.toLowerCase()} in ${funcContext}`,
                `Ensure edge cases are handled`,
                `Maintain original functionality`
            ];
        }
        const prompt = `In \`${fileName}\`, refactor ${funcContext}:\n\n${steps
            .map(s => `* ${s}`)
            .join('\n')}`;
        return `<details>
<summary>📋 Copy prompt for IDE AI</summary>

\`\`\`
${prompt}
\`\`\`

</details>`;
    }
    /**
     * Generate italic issue title (specific, 1 line)
     */
    generateIssueTitle(description, type, functionName, path) {
        const funcRef = functionName ? `\`${functionName}\`` : 'this code';
        const fileName = path.split('/').pop() || path;
        // Pattern-specific titles
        if (/mutat/i.test(description)) {
            return `Unsafe object mutation in ${funcRef}`;
        }
        else if (/null|undefined/i.test(description)) {
            return `Null safety issue in ${funcRef}`;
        }
        else if (/async|await/i.test(description)) {
            return `Async handling error in ${funcRef}`;
        }
        else if (/syntax/i.test(description)) {
            return `Syntax error in ${funcRef}`;
        }
        else if (/security/i.test(description)) {
            return `Security vulnerability in ${funcRef}`;
        }
        else if (/performance|slow/i.test(description)) {
            return `Performance issue in ${funcRef}`;
        }
        // Generic: extract key action or first key phrase
        const keyPhrase = description
            .replace(/this code|the function|the method/gi, funcRef)
            .split(/[.!?]/)[0]
            .trim();
        if (keyPhrase.length > 10 && keyPhrase.length < 80) {
            return keyPhrase.charAt(0).toUpperCase() + keyPhrase.slice(1);
        }
        return `${type} in \`${fileName}\``;
    }
    /**
     * Generate short description (1-2 lines, no may/might)
     */
    generateShortDescriptionV2(description, type, path, functionName, context) {
        const funcRef = functionName ? `\`${functionName}\`` : 'this code';
        const varRef = context.variableName
            ? `\`${context.variableName}\``
            : 'this value';
        const fileName = path.split('/').pop() || path;
<<<<<<< HEAD
        // Clean weak language using consolidated normalizer
        const cleaned = (0, text_normalizer_1.normalizeReviewLanguage)(description);
=======
        // Clean weak language
        const cleaned = description
            .replace(/may\s+/gi, '')
            .replace(/might\s+/gi, '')
            .replace(/could\s+/gi, '')
            .replace(/seems\s+/gi, '')
            .replace(/appears\s+/gi, '')
            .replace(/potentially\s+/gi, '')
            .replace(/possibly\s+/gi, '')
            .replace(/probably\s+/gi, '')
            .trim();
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        // Pattern-specific descriptions
        if (context.pattern === 'mutation' || /mutat/i.test(cleaned)) {
            return `\`${fileName}\`: ${funcRef} mutates ${varRef} directly. This causes side effects when the object is reused.`;
        }
        else if (context.pattern === 'null-safety' ||
            /null|undefined/i.test(cleaned)) {
            return `\`${fileName}\`: ${funcRef} accesses ${varRef} without validation. This throws a runtime error.`;
        }
        else if (context.pattern === 'async' || /async|await/i.test(cleaned)) {
            return `\`${fileName}\`: ${funcRef} handles promises incorrectly. This causes race conditions or swallowed errors.`;
        }
        else if (/syntax/i.test(cleaned)) {
            return `\`${fileName}\`: ${funcRef} contains invalid syntax that prevents execution.`;
        }
        // Generic: take first 1-2 sentences, limit to 120 chars
        const sentences = cleaned.split(/[.!?]+/).filter(s => s.trim().length > 5);
        if (sentences.length >= 2) {
            const combined = `${sentences[0].trim()}. ${sentences[1].trim()}.`;
            return combined.length > 120
                ? combined.substring(0, 117) + '...'
                : combined;
        }
        const single = sentences[0] || cleaned;
        return single.length > 120 ? single.substring(0, 117) + '...' : single;
    }
    /**
     * Map internal confidence to High/Medium/Low
     */
    mapConfidence(level, astValid, validationConfidence) {
        if (level === 'critical')
            return 'High';
        if (level === 'major')
            return astValid ? 'High' : 'Medium';
        if (level === 'minor')
            return validationConfidence === 'strong' ? 'Medium' : 'Low';
        return 'Low';
    }
    /**
     * Format compact validation for dropdown
     */
    formatValidationCompact(astValid, remedy, validationConfidence) {
        const items = [];
        // AST validation status
        if (astValid === true) {
            items.push(`- **AST:** Passed`);
        }
        else if (astValid === false) {
            items.push(`- **AST:** Failed`);
        }
        else {
            items.push(`- **AST:** Not verified`);
        }
        // Auto-fix status
        if (remedy) {
            if (validationConfidence === 'strong') {
                items.push(`- **Auto-fix:** Available (verified)`);
            }
            else if (validationConfidence === 'partial') {
                items.push(`- **Auto-fix:** Available (review suggested)`);
            }
            else {
                items.push(`- **Auto-fix:** Available`);
            }
        }
        else {
            items.push(`- **Auto-fix:** Not available`);
        }
        return items.join('\n');
    }
    /**
     * FIX 1: Get clean issue type label (no special chars)
     */
    getIssueTypeLabel(type, level) {
        const typeLower = type.toLowerCase();
        if (typeLower.includes('bug') || typeLower.includes('error'))
            return 'Bug';
        if (typeLower.includes('security'))
            return 'Security issue';
        if (typeLower.includes('performance'))
            return 'Performance issue';
        if (typeLower.includes('mutation'))
            return 'Object mutation';
        if (typeLower.includes('null'))
            return 'Null safety';
        if (typeLower.includes('async'))
            return 'Async issue';
        if (typeLower.includes('syntax'))
            return 'Syntax error';
        if (level === 'critical')
            return 'Critical issue';
        if (level === 'major')
            return 'Major issue';
        if (level === 'minor')
            return 'Potential issue';
        return 'Suggestion';
    }
    /**
     * PART 1: Generate minimal diff - handles raw code, produces clean diff
     */
    generateMinimalDiff(original, fixed) {
        if (!fixed)
            return '';
        // If no original code, we'll show fixed as additions (handled below)
        // Sanitize inputs
        const cleanOriginal = (0, exports.sanitizeText)(original).trim();
        const cleanFixed = (0, exports.sanitizeText)(fixed).trim();
        const origLines = cleanOriginal.split('\n');
        const fixedLines = cleanFixed.split('\n');
        const diffLines = [];
        let changesFound = 0;
        // Find changed lines
        for (let i = 0; i < Math.max(origLines.length, fixedLines.length); i++) {
            const origLine = origLines[i] || '';
            const fixedLine = fixedLines[i] || '';
            if (origLine !== fixedLine) {
                if (origLine && origLine.trim()) {
                    diffLines.push(`- ${origLine}`);
                    changesFound++;
                }
                if (fixedLine && fixedLine.trim()) {
                    diffLines.push(`+ ${fixedLine}`);
                    changesFound++;
                }
                // Limit to 8 lines of changes
                if (diffLines.length >= 8)
                    break;
            }
        }
        // If no changes detected, show fixed code as added
        if (changesFound === 0 && cleanFixed) {
            const fixedPreview = cleanFixed.split('\n').slice(0, 4);
            for (const line of fixedPreview) {
                if (line.trim())
                    diffLines.push(`+ ${line}`);
            }
        }
        if (diffLines.length === 0) {
            return '';
        }
        return diffLines.join('\n');
    }
    /**
     * FIX 5: Clean impact - 2 bullets max, no generic language
     */
    generateCleanImpact(type, level, context) {
        const varRef = context.variableName
            ? `\`${context.variableName}\``
            : 'this value';
        const pattern = context.pattern || type.toLowerCase();
        const impacts = {
            mutation: `- Runtime crash: accessing undefined throws TypeError\n- Unstable behavior: breaks execution flow`,
            'null-safety': `- Runtime crash: accessing undefined throws TypeError\n- Unstable behavior: breaks execution flow`,
            async: `- Race conditions: hard to reproduce timing bugs\n- Silent failures: errors swallowed without handling`,
            syntax: `- Build failure: code cannot execute\n- CI/CD block: pipelines will reject this commit`,
            security: `- Data exposure: unauthorized access possible\n- Compliance risk: security requirements violated`,
            performance: `- Resource waste: unnecessary computation\n- Scaling issues: problems compound under load`
        };
        return (impacts[pattern] ||
            `- Code quality: can be improved\n- Maintainability: makes future changes harder`);
    }
    async deletePendingReview(pullNumber) {
        try {
            const reviews = await octokit_1.octokit.pulls.listReviews({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                pull_number: pullNumber
            });
            const pendingReview = reviews.data.find(review => review.state === 'PENDING');
            if (pendingReview) {
                info(`Deleting pending review for PR #${pullNumber} id: ${pendingReview.id}`);
                try {
                    await octokit_1.octokit.pulls.deletePendingReview({
                        owner: exports.repo.owner,
                        repo: exports.repo.repo,
                        pull_number: pullNumber,
                        review_id: pendingReview.id
                    });
                }
                catch (e) {
                    warning(`Failed to delete pending review: ${e}`);
                }
            }
        }
        catch (e) {
            warning(`Failed to list reviews: ${e}`);
        }
    }
<<<<<<< HEAD
    generateMasterAIPrompt() {
        if (this.reviewCommentsBuffer.length === 0)
            return '';
        const files = [...new Set(this.reviewCommentsBuffer.map(c => c.path))];
        const issues = this.reviewCommentsBuffer.map(c => {
            const title = c.message.split('\n')[0] || c.message;
            return title.replace(/^[^:]+:\s*/, '').trim();
        }).filter(i => i.length > 0);
        if (files.length === 0 || issues.length === 0)
            return '';
        return `<details>
<summary>🤖 Master AI Prompt</summary>

\`\`\`txt
Review and fix all issues identified in this PR.

Requirements:
- Preserve existing functionality
- Maintain project coding style
- Avoid modifying unrelated logic
- Handle edge cases safely
- Ensure tests continue passing

Files requiring attention:
${files.map(f => `- ${f}`).join('\n')}

Issues:
${issues.map((i, idx) => `${idx + 1}. ${i}`).join('\n')}
\`\`\`

</details>`;
    }
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    async submitReview(pullNumber, commitId, statusMsg) {
        // IDEMPOTENCY: Check if we've already reviewed this commit
        if (await this.hasReviewedCommit(pullNumber, commitId)) {
            info(`Skipping duplicate review for commit ${commitId.substring(0, 7)}`);
            return;
        }
        // Mark this commit as reviewed
        this.reviewedCommits.add(commitId);
<<<<<<< HEAD
        const masterPrompt = this.generateMasterAIPrompt();
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        const bodyHeader = `${exports.COMMENT_GREETING}

${statusMsg}

<<<<<<< HEAD
${masterPrompt}

=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
${exports.PRIX_FOOTER}`;
        if (this.reviewCommentsBuffer.length === 0) {
            // Submit empty review with statusMsg
            info(`Submitting empty review for PR #${pullNumber}`);
            try {
                await octokit_1.octokit.pulls.createReview({
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    pull_number: pullNumber,
                    commit_id: commitId,
                    event: 'COMMENT',
                    body: bodyHeader
                });
            }
            catch (e) {
                warning(`Failed to submit empty review: ${e}`);
            }
            return;
        }
        // De-duplicate and clear existing bot comments in the same range
        for (const comment of this.reviewCommentsBuffer) {
            const comments = await this.getCommentsAtRange(pullNumber, comment.path, comment.startLine, comment.endLine);
            for (const c of comments) {
                if (c.body.includes(exports.COMMENT_TAG)) {
                    try {
                        await octokit_1.octokit.pulls.deleteReviewComment({
                            owner: exports.repo.owner,
                            repo: exports.repo.repo,
                            comment_id: c.id
                        });
                    }
                    catch (e) {
                        warning(`Failed to delete review comment: ${e}`);
                    }
                }
            }
        }
        await this.deletePendingReview(pullNumber);
        // ELITE: Sort comments by priority (Critical → Major → Minor → Info)
        this.reviewCommentsBuffer.sort((a, b) => (a.priority || 3) - (b.priority || 3));
        // Unified Review: All comments are standalone threads to support suggestions
        const pushableComments = this.reviewCommentsBuffer.map(comment => this.generateCommentData(comment));
        try {
            const review = await octokit_1.octokit.pulls.createReview({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                pull_number: pullNumber,
                commit_id: commitId,
                comments: pushableComments.map(comment => comment)
            });
            info(`Submitting review for PR #${pullNumber}, total comments: ${pushableComments.length}, review id: ${review.data.id}`);
            await octokit_1.octokit.pulls.submitReview({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                pull_number: pullNumber,
                review_id: review.data.id,
                event: 'COMMENT',
                body: bodyHeader
            });
        }
        catch (e) {
            warning(`Failed to create review: ${e}. Falling back to individual comments.`);
            await this.deletePendingReview(pullNumber);
            let commentCounter = 0;
            for (const comment of pushableComments) {
                info(`Creating new review comment for ${comment.path}:${comment.startLine}-${comment.endLine}: ${comment.message}`);
                const commentData = {
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    pull_number: pullNumber,
                    commit_id: commitId,
                    ...comment
                };
                try {
                    await octokit_1.octokit.pulls.createReviewComment(commentData);
                }
                catch (ee) {
                    warning(`Failed to create review comment: ${ee}`);
                }
                commentCounter++;
                info(`Comment ${commentCounter}/${pushableComments.length} posted`);
            }
        }
    }
    generateCommentData(comment) {
        const commentData = {
            path: comment.path,
            body: comment.message,
            line: comment.endLine
        };
        if (comment.startLine !== comment.endLine) {
            commentData.start_line = comment.startLine;
            commentData.start_side = 'RIGHT';
        }
        return commentData;
    }
    async reviewCommentReply(pullNumber, topLevelComment, message) {
        const reply = `${exports.COMMENT_GREETING}

${message}

${exports.PRIX_FOOTER}

${exports.COMMENT_REPLY_TAG}`;
        try {
            // Post the reply to the user comment
            await octokit_1.octokit.pulls.createReplyForReviewComment({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                pull_number: pullNumber,
                body: reply,
                comment_id: topLevelComment.id
            });
        }
        catch (error) {
            warning(`Failed to reply to the top-level comment ${error}`);
            try {
                await octokit_1.octokit.pulls.createReplyForReviewComment({
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    pull_number: pullNumber,
                    body: `Could not post the reply to the top-level comment due to the following error: ${error}`,
                    comment_id: topLevelComment.id
                });
            }
            catch (e) {
                warning(`Failed to reply to the top-level comment ${e}`);
            }
        }
        try {
            if (topLevelComment.body.includes(exports.COMMENT_TAG)) {
                // replace COMMENT_TAG with COMMENT_REPLY_TAG in topLevelComment
                const newBody = topLevelComment.body.replace(exports.COMMENT_TAG, exports.COMMENT_REPLY_TAG);
                await octokit_1.octokit.pulls.updateReviewComment({
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    comment_id: topLevelComment.id,
                    body: newBody
                });
            }
        }
        catch (error) {
            warning(`Failed to update the top-level comment ${error}`);
        }
    }
    async getCommentsWithinRange(pullNumber, path, startLine, endLine) {
        const comments = await this.listReviewComments(pullNumber);
        return comments.filter((comment) => comment.path === path &&
            comment.body !== '' &&
            ((comment.start_line !== undefined &&
                comment.start_line >= startLine &&
                comment.line <= endLine) ||
                (startLine === endLine && comment.line === endLine)));
    }
    async getCommentsAtRange(pullNumber, path, startLine, endLine) {
        const comments = await this.listReviewComments(pullNumber);
        return comments.filter((comment) => comment.path === path &&
            comment.body !== '' &&
            ((comment.start_line !== undefined &&
                comment.start_line === startLine &&
                comment.line === endLine) ||
                (startLine === endLine && comment.line === endLine)));
    }
    async getCommentChainsWithinRange(pullNumber, path, startLine, endLine, tag = '') {
        const existingComments = await this.getCommentsWithinRange(pullNumber, path, startLine, endLine);
        // find all top most comments
        const topLevelComments = [];
        for (const comment of existingComments) {
            if (!comment.in_reply_to_id) {
                topLevelComments.push(comment);
            }
        }
        let allChains = '';
        let chainNum = 0;
        for (const topLevelComment of topLevelComments) {
            // get conversation chain
            const chain = await this.composeCommentChain(existingComments, topLevelComment);
            if (chain && chain.includes(tag)) {
                chainNum += 1;
                allChains += `Conversation Chain ${chainNum}:
${chain}
---
`;
            }
        }
        return allChains;
    }
    async composeCommentChain(reviewComments, topLevelComment) {
        const conversationChain = reviewComments
            .filter((cmt) => cmt.in_reply_to_id === topLevelComment.id)
            .map((cmt) => `${cmt.user.login}: ${cmt.body}`);
        conversationChain.unshift(`${topLevelComment.user.login}: ${topLevelComment.body}`);
        return conversationChain.join('\n---\n');
    }
    async getCommentChain(pullNumber, comment) {
        try {
            const reviewComments = await this.listReviewComments(pullNumber);
            const topLevelComment = await this.getTopLevelComment(reviewComments, comment);
            const chain = await this.composeCommentChain(reviewComments, topLevelComment);
            return { chain, topLevelComment };
        }
        catch (e) {
            warning(`Failed to get conversation chain: ${e}`);
            return {
                chain: '',
                topLevelComment: null
            };
        }
    }
    async getTopLevelComment(reviewComments, comment) {
        let topLevelComment = comment;
        while (topLevelComment.in_reply_to_id) {
            const parentComment = reviewComments.find((cmt) => cmt.id === topLevelComment.in_reply_to_id);
            if (parentComment) {
                topLevelComment = parentComment;
            }
            else {
                break;
            }
        }
        return topLevelComment;
    }
    reviewCommentsCache = {};
    async listReviewComments(target) {
        if (this.reviewCommentsCache[target]) {
            return this.reviewCommentsCache[target];
        }
        const allComments = [];
        let page = 1;
        try {
            for (;;) {
                const { data: comments } = await octokit_1.octokit.pulls.listReviewComments({
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    pull_number: target,
                    page,
                    per_page: 100
                });
                allComments.push(...comments);
                page++;
                if (!comments || comments.length < 100) {
                    break;
                }
            }
            this.reviewCommentsCache[target] = allComments;
            return allComments;
        }
        catch (e) {
            warning(`Failed to list review comments: ${e}`);
            return allComments;
        }
    }
    async create(body, target) {
        try {
            // get comment ID from the response
            const response = await octokit_1.octokit.issues.createComment({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                issue_number: target,
                body
            });
            // add comment to issueCommentsCache
            if (this.issueCommentsCache[target]) {
                this.issueCommentsCache[target].push(response.data);
            }
            else {
                this.issueCommentsCache[target] = [response.data];
            }
        }
        catch (e) {
            warning(`Failed to create comment: ${e}`);
        }
    }
    async replace(body, tag, target) {
        try {
            const cmt = await this.findCommentWithTag(tag, target);
            if (cmt) {
                await octokit_1.octokit.issues.updateComment({
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    comment_id: cmt.id,
                    body
                });
            }
            else {
                await this.create(body, target);
            }
        }
        catch (e) {
            warning(`Failed to replace comment: ${e}`);
        }
    }
    async findCommentWithTag(tag, target) {
        try {
            const comments = await this.listComments(target);
            for (const cmt of comments) {
                if (cmt.body && cmt.body.includes(tag)) {
                    return cmt;
                }
            }
            return null;
        }
        catch (e) {
            warning(`Failed to find comment with tag: ${e}`);
            return null;
        }
    }
    issueCommentsCache = {};
    async listComments(target) {
        if (this.issueCommentsCache[target]) {
            return this.issueCommentsCache[target];
        }
        const allComments = [];
        let page = 1;
        try {
            for (;;) {
                const { data: comments } = await octokit_1.octokit.issues.listComments({
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    issue_number: target,
                    page,
                    per_page: 100
                });
                allComments.push(...comments);
                page++;
                if (!comments || comments.length < 100) {
                    break;
                }
            }
            this.issueCommentsCache[target] = allComments;
            return allComments;
        }
        catch (e) {
            warning(`Failed to list comments: ${e}`);
            return allComments;
        }
    }
    // function that takes a comment body and returns the list of commit ids that have been reviewed
    // commit ids are comments between the commit_ids_reviewed_start and commit_ids_reviewed_end markers
    // <!-- [commit_id] -->
    getReviewedCommitIds(commentBody) {
        const start = commentBody.indexOf(exports.COMMIT_ID_START_TAG);
        const end = commentBody.indexOf(exports.COMMIT_ID_END_TAG);
        if (start === -1 || end === -1) {
            return [];
        }
        const ids = commentBody.substring(start + exports.COMMIT_ID_START_TAG.length, end);
        // remove the <!-- and --> markers from each id and extract the id and remove empty strings
        return ids
            .split('<!--')
            .map(id => id.replace('-->', '').trim())
            .filter(id => id !== '');
    }
    // get review commit ids comment block from the body as a string
    // including markers
    getReviewedCommitIdsBlock(commentBody) {
        const start = commentBody.indexOf(exports.COMMIT_ID_START_TAG);
        const end = commentBody.indexOf(exports.COMMIT_ID_END_TAG);
        if (start === -1 || end === -1) {
            return '';
        }
        return commentBody.substring(start, end + exports.COMMIT_ID_END_TAG.length);
    }
    // add a commit id to the list of reviewed commit ids
    // if the marker doesn't exist, add it
    addReviewedCommitId(commentBody, commitId) {
        const start = commentBody.indexOf(exports.COMMIT_ID_START_TAG);
        const end = commentBody.indexOf(exports.COMMIT_ID_END_TAG);
        if (start === -1 || end === -1) {
            return `${commentBody}\n${exports.COMMIT_ID_START_TAG}\n<!-- ${commitId} -->\n${exports.COMMIT_ID_END_TAG}`;
        }
        const ids = commentBody.substring(start + exports.COMMIT_ID_START_TAG.length, end);
        return `${commentBody.substring(0, start + exports.COMMIT_ID_START_TAG.length)}${ids}<!-- ${commitId} -->\n${commentBody.substring(end)}`;
    }
    // given a list of commit ids provide the highest commit id that has been reviewed
    getHighestReviewedCommitId(commitIds, reviewedCommitIds) {
        for (let i = commitIds.length - 1; i >= 0; i--) {
            if (reviewedCommitIds.includes(commitIds[i])) {
                return commitIds[i];
            }
        }
        return '';
    }
    async getAllCommitIds() {
        const allCommits = [];
        let page = 1;
        let commits;
        if (exports.context && exports.context.payload && exports.context.payload.pull_request != null) {
            do {
                commits = await octokit_1.octokit.pulls.listCommits({
                    owner: exports.repo.owner,
                    repo: exports.repo.repo,
                    pull_number: exports.context.payload.pull_request.number,
                    per_page: 100,
                    page
                });
                allCommits.push(...commits.data.map(commit => commit.sha));
                page++;
            } while (commits.data.length > 0);
        }
        return allCommits;
    }
    // add in-progress status to the comment body
    addInProgressStatus(commentBody, statusMsg) {
        const start = commentBody.indexOf(exports.IN_PROGRESS_START_TAG);
        const end = commentBody.indexOf(exports.IN_PROGRESS_END_TAG);
        // add to the beginning of the comment body if the marker doesn't exist
        // otherwise do nothing
        if (start === -1 || end === -1) {
            return `${exports.IN_PROGRESS_START_TAG}

Currently reviewing new changes in this PR...

${statusMsg}

${exports.IN_PROGRESS_END_TAG}

---

${commentBody}`;
        }
        return commentBody;
    }
    // remove in-progress status from the comment body
    removeInProgressStatus(commentBody) {
        const start = commentBody.indexOf(exports.IN_PROGRESS_START_TAG);
        const end = commentBody.indexOf(exports.IN_PROGRESS_END_TAG);
        // remove the in-progress status if the marker exists
        // otherwise do nothing
        if (start !== -1 && end !== -1) {
            return (commentBody.substring(0, start) +
                commentBody.substring(end + exports.IN_PROGRESS_END_TAG.length));
        }
        return commentBody;
    }
}
exports.Commenter = Commenter;
//# sourceMappingURL=commenter.js.map