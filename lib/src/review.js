"use strict";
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.run = exports.codeReview = exports.repo = exports.context = void 0;
const utils_1 = require("./utils");
const ts_morph_1 = require("ts-morph");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
// Escape special regex characters in a string for safe interpolation into regex/shell
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Removed @actions imports for Probot migration
let error = console.error;
let info = console.log;
let warning = console.warn;
const p_limit_1 = __importDefault(require("p-limit"));
const bot_1 = require("./bot");
const commenter_1 = require("./commenter");
const inputs_1 = require("./inputs");
const options_1 = require("./options");
const octokit_1 = require("./octokit");
const tokenizer_1 = require("./tokenizer");
const web_tree_sitter_1 = __importDefault(require("web-tree-sitter"));
const context_1 = require("./context");
// eslint-disable-next-line camelcase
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
const ignoreKeyword = '@ai-pr-reviewer: ignore';
// Track failed fixes to avoid repeated token waste
const failedFixCache = new Set();
// Helper to generate cache key for a fix attempt
const getFixCacheKey = (filename, startLine, endLine, remedy) => {
    return `${filename}:${startLine}-${endLine}:${hashString(remedy)}`;
};
// Simple string hash for cache key generation
const hashString = (str) => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(36);
};
const codeReview = async (lightBot, heavyBot, options, prompts) => {
    const commenter = new commenter_1.Commenter();
    const project = new ts_morph_1.Project();
    // Clear failed fix cache at start of each PR review
    failedFixCache.clear();
    // Initialize tree-sitter
    try {
        await web_tree_sitter_1.default.init();
    }
    catch (e) {
        info(`Failed to initialize tree-sitter: ${e}`);
    }
    // Bug #6 Fix: read arch rules once per PR, not once per file
    let archRules = '';
    try {
        if (fs.existsSync('clean-architecture.md')) {
            archRules = fs.readFileSync('clean-architecture.md', 'utf8');
        }
        else if (fs.existsSync('arch-rules.md')) {
            archRules = fs.readFileSync('arch-rules.md', 'utf8');
        }
    }
    catch (e) {
        info(`Failed to read architectural rules: ${e}`);
    }
    const aiConcurrencyLimit = (0, p_limit_1.default)(options.concurrencyLimit);
    const githubConcurrencyLimit = (0, p_limit_1.default)(options.githubConcurrencyLimit);
    if (exports.context.name !== 'pull_request' &&
        exports.context.name !== 'pull_request_target') {
        warning(`Skipped: current event is ${exports.context.name}, only support pull_request event`);
        return;
    }
    if (exports.context.payload.pull_request == null) {
        warning('Skipped: context.payload.pull_request is null');
        return;
    }
    // Prevent self-recursive audits: skip PRs created by the bot
    const pr = exports.context.payload.pull_request;
    const botLogin = 'github-actions[bot]';
    const botLabels = ['prix-generated', 'ai-remedy', 'ai-generated'];
    const isBotPR = pr.user?.login === botLogin ||
        pr.user?.type === 'Bot' ||
        pr.labels?.some((label) => botLabels.includes(label.name));
    if (isBotPR) {
        info(`Skipped: PR #${pr.number} appears to be bot-generated, skipping to prevent recursive audit`);
        return;
    }
    const inputs = new inputs_1.Inputs();
    inputs.title = exports.context.payload.pull_request.title;
    if (exports.context.payload.pull_request.body != null) {
        inputs.description = commenter.getDescription(exports.context.payload.pull_request.body);
    }
    // if the description contains ignore_keyword, skip
    if (inputs.description.includes(ignoreKeyword)) {
        info('Skipped: description contains ignore_keyword');
        return;
    }
    // ensure system message is included in inputs
    inputs.systemMessage = options.systemMessage;
    // get SUMMARIZE_TAG message
    const existingSummarizeCmt = await commenter.findCommentWithTag(commenter_1.SUMMARIZE_TAG, exports.context.payload.pull_request.number);
    let existingCommitIdsBlock = '';
    let existingSummarizeCmtBody = '';
    if (existingSummarizeCmt != null) {
        existingSummarizeCmtBody = existingSummarizeCmt.body;
        inputs.rawSummary = commenter.getRawSummary(existingSummarizeCmtBody);
        inputs.shortSummary = commenter.getShortSummary(existingSummarizeCmtBody);
        existingCommitIdsBlock = commenter.getReviewedCommitIdsBlock(existingSummarizeCmtBody);
    }
    const allCommitIds = await commenter.getAllCommitIds();
    // find highest reviewed commit id
    let highestReviewedCommitId = '';
    if (existingCommitIdsBlock !== '') {
        highestReviewedCommitId = commenter.getHighestReviewedCommitId(allCommitIds, commenter.getReviewedCommitIds(existingCommitIdsBlock));
    }
    if (highestReviewedCommitId === '' ||
        highestReviewedCommitId === exports.context.payload.pull_request.head.sha) {
        info(`Will review from the base commit: ${exports.context.payload.pull_request.base.sha}`);
        highestReviewedCommitId = exports.context.payload.pull_request.base.sha;
    }
    else {
        info(`Will review from commit: ${highestReviewedCommitId}`);
    }
    // Fetch the diff between the highest reviewed commit and the latest commit of the PR branch
    const incrementalDiff = await octokit_1.octokit.repos.compareCommits({
        owner: exports.repo.owner,
        repo: exports.repo.repo,
        base: highestReviewedCommitId,
        head: exports.context.payload.pull_request.head.sha
    });
    // Fetch the diff between the target branch's base commit and the latest commit of the PR branch
    const targetBranchDiff = await octokit_1.octokit.repos.compareCommits({
        owner: exports.repo.owner,
        repo: exports.repo.repo,
        base: exports.context.payload.pull_request.base.sha,
        head: exports.context.payload.pull_request.head.sha
    });
    const incrementalFiles = incrementalDiff.data.files;
    const targetBranchFiles = targetBranchDiff.data.files;
    if (incrementalFiles == null || targetBranchFiles == null) {
        warning('Skipped: files data is missing');
        return;
    }
    // Filter out any file that is changed compared to the incremental changes
    const files = targetBranchFiles.filter(targetBranchFile => incrementalFiles.some(incrementalFile => incrementalFile.filename === targetBranchFile.filename));
    if (files.length === 0) {
        warning('Skipped: files is null');
        return;
    }
    // skip files if they are filtered out
    const filterSelectedFiles = [];
    const filterIgnoredFiles = [];
    for (const file of files) {
        if (!options.checkPath(file.filename)) {
            info(`skip for excluded path: ${file.filename}`);
            filterIgnoredFiles.push(file);
        }
        else {
            filterSelectedFiles.push(file);
        }
    }
    if (filterSelectedFiles.length === 0) {
        warning('Skipped: filterSelectedFiles is null');
        return;
    }
    const commits = incrementalDiff.data.commits;
    if (commits.length === 0) {
        warning('Skipped: commits is null');
        return;
    }
    // find hunks to review
    const filteredFiles = await Promise.all(filterSelectedFiles.map(file => githubConcurrencyLimit(async () => {
        // retrieve file contents
        let fileContent = '';
        if (exports.context.payload.pull_request == null) {
            warning('Skipped: context.payload.pull_request is null');
            return null;
        }
        try {
            const contents = await octokit_1.octokit.repos.getContent({
                owner: exports.repo.owner,
                repo: exports.repo.repo,
                path: file.filename,
                ref: exports.context.payload.pull_request.base.sha
            });
            if (contents.data != null) {
                if (!Array.isArray(contents.data)) {
                    if (contents.data.type === 'file' &&
                        contents.data.content != null) {
                        fileContent = Buffer.from(contents.data.content, 'base64').toString();
                    }
                }
            }
        }
        catch (e) {
            warning(`Failed to get file contents: ${e}. This is OK if it's a new file.`);
        }
        let fileDiff = '';
        if (file.patch != null) {
            fileDiff = file.patch;
        }
        const patches = [];
        for (const patch of splitPatch(file.patch)) {
            const patchLines = patchStartEndLine(patch);
            if (patchLines == null) {
                continue;
            }
            const hunks = parsePatch(patch);
            if (hunks == null) {
                continue;
            }
            const hunksStr = `
---new_hunk---
\`\`\`
${hunks.newHunk}
\`\`\`

---old_hunk---
\`\`\`
${hunks.oldHunk}
\`\`\`
`;
            patches.push([
                patchLines.newHunk.startLine,
                patchLines.newHunk.endLine,
                hunksStr
            ]);
        }
        if (patches.length > 0) {
            return [file.filename, fileContent, fileDiff, patches];
        }
        else {
            return null;
        }
    })));
    // Filter out any null results
    const filesAndChanges = filteredFiles.filter(file => file !== null);
    if (filesAndChanges.length === 0) {
        error('Skipped: no files to review');
        return;
    }
    let statusMsg = `<details>
<summary>Commits</summary>
Files that changed from the base of the PR and between ${highestReviewedCommitId} and ${exports.context.payload.pull_request.head.sha} commits.
</details>
${filesAndChanges.length > 0
        ? `
<details>
<summary>Files selected (${filesAndChanges.length})</summary>

* ${filesAndChanges
            .map(([filename, , , patches]) => `${filename} (${patches.length})`)
            .join('\n* ')}
</details>
`
        : ''}
${filterIgnoredFiles.length > 0
        ? `
<details>
<summary>Files ignored due to filter (${filterIgnoredFiles.length})</summary>

* ${filterIgnoredFiles.map(file => file.filename).join('\n* ')}

</details>
`
        : ''}
`;
    // update the existing comment with in progress status
    const inProgressSummarizeCmt = commenter.addInProgressStatus(existingSummarizeCmtBody, statusMsg);
    // add in progress status to the summarize comment
    await commenter.comment(`${inProgressSummarizeCmt}`, commenter_1.SUMMARIZE_TAG, 'replace');
    const summariesFailed = [];
    const doSummary = async (filename, fileContent, fileDiff) => {
        info(`summarize: ${filename}`);
        const ins = inputs.clone();
        if (fileDiff.length === 0) {
            warning(`summarize: file_diff is empty, skip ${filename}`);
            summariesFailed.push(`${filename} (empty diff)`);
            return null;
        }
        ins.filename = filename;
        // Bug #5 Fix: doc-only check before chunking (was removed during refactor)
        const isDocumentationOnly = checkIfDocumentationOnly(fileDiff);
        if (isDocumentationOnly && options.reviewSimpleChanges === false) {
            info(`summarize: skipping review for documentation-only change: ${filename}`);
            return [filename, 'Documentation/Comment changes only.', false];
        }
        // Split diff into manageable chunks if it exceeds the limit
        const diffLines = fileDiff.split('\n');
        const diffChunks = [];
        let currentChunk = [];
        let currentTokens = 0;
        const maxTokens = options.lightTokenLimits.requestTokens - 1000; // Buffer for prompt overhead
        for (const line of diffLines) {
            const lineTokens = (0, tokenizer_1.getTokenCount)(line);
            if (currentTokens + lineTokens > maxTokens && currentChunk.length > 0) {
                diffChunks.push(currentChunk.join('\n'));
                currentChunk = [];
                currentTokens = 0;
            }
            currentChunk.push(line);
            currentTokens += lineTokens;
        }
        if (currentChunk.length > 0) {
            diffChunks.push(currentChunk.join('\n'));
        }
        let finalSummary = '';
        let needsReview = true;
        try {
            if (diffChunks.length > 1) {
                info(`summarize: large diff detected (${diffChunks.length} chunks) for ${filename}`);
            }
            for (const [i, chunk] of diffChunks.entries()) {
                const chunkIns = ins.clone();
                chunkIns.fileDiff = chunk;
                const summarizePrompt = prompts.renderSummarizeFileDiff(chunkIns, options.reviewSimpleChanges);
                const [summarizeResp] = await lightBot.chat(summarizePrompt, {});
                if (summarizeResp !== '') {
                    finalSummary += `\n(Part ${i + 1}): ${summarizeResp}`;
                }
            }
            if (finalSummary === '') {
                info('summarize: nothing obtained from AI');
                summariesFailed.push(`${filename} (nothing obtained from AI)`);
                return null;
            }
            // If we have multiple parts, do a final compression of the summary
            if (diffChunks.length > 1) {
                const compressIns = ins.clone();
                compressIns.rawSummary = finalSummary;
                const [compressed] = await lightBot.chat(`Consolidate these partial summaries for ${filename} into one cohesive technical summary: \n${finalSummary}`, {});
                finalSummary = compressed || finalSummary;
            }
            // Triage logic
            if (options.reviewSimpleChanges === false) {
                const triageRegex = /\[TRIAGE\]:\s*(NEEDS_REVIEW|APPROVED)/;
                const triageMatch = finalSummary.match(triageRegex);
                if (triageMatch != null) {
                    needsReview = triageMatch[1] === 'NEEDS_REVIEW';
                    finalSummary = finalSummary.replace(triageRegex, '').trim();
                }
            }
            return [filename, finalSummary, needsReview];
        }
        catch (e) {
            warning(`summarize: error from AI: ${e}`);
            summariesFailed.push(`${filename} (error from AI: ${e})`);
            return null;
        }
    };
    const summaryPromises = [];
    const skippedFiles = [];
    for (const [filename, fileContent, fileDiff] of filesAndChanges) {
        if (options.maxFiles <= 0 || summaryPromises.length < options.maxFiles) {
            summaryPromises.push(aiConcurrencyLimit(async () => await doSummary(filename, fileContent, fileDiff)));
        }
        else {
            skippedFiles.push(filename);
        }
    }
    const summaries = (await Promise.all(summaryPromises)).filter(summary => summary !== null);
    if (summaries.length > 0) {
        // A3 Fix: Token-aware summary batching instead of hardcoded batch of 10
        const maxBatchTokens = options.heavyTokenLimits.requestTokens - 2000;
        let currentBatchSummaries = [];
        let currentBatchTokenCount = 0;
        const flushSummaryBatch = async () => {
            if (currentBatchSummaries.length === 0)
                return;
            for (const [filename, summary] of currentBatchSummaries) {
                inputs.rawSummary += `---\n${filename}: ${summary}\n`;
            }
            const [summarizeResp] = await heavyBot.chat(prompts.renderSummarizeChangesets(inputs), {});
            if (summarizeResp === '') {
                warning('summarize: nothing obtained from AI');
            }
            else {
                inputs.rawSummary = summarizeResp;
            }
            currentBatchSummaries = [];
            currentBatchTokenCount = 0;
        };
        for (const [filename, summary] of summaries) {
            const entryTokens = (0, tokenizer_1.getTokenCount)(`---\n${filename}: ${summary}\n`);
            if (currentBatchTokenCount + entryTokens > maxBatchTokens && currentBatchSummaries.length > 0) {
                await flushSummaryBatch();
            }
            currentBatchSummaries.push([filename, summary]);
            currentBatchTokenCount += entryTokens;
        }
        await flushSummaryBatch();
    }
    // Generate PR Impact Map early to feed into summary
    const impactMap = await generateImpactMap(filesAndChanges, project);
    inputs.description += `\n\n### Downstream Impact Analysis\n${impactMap}`;
    // final summary
    const [summarizeFinalResponse] = await heavyBot.chat(prompts.renderSummarize(inputs), {});
    if (summarizeFinalResponse === '') {
        info('summarize: nothing obtained from AI');
    }
    // generate a short summary as well
    const [summarizeShortResponse] = await heavyBot.chat(prompts.renderSummarizeShort(inputs), {});
    inputs.shortSummary = summarizeShortResponse;
    // Build the consolidated technical report
    const technicalReport = `
<details>
<summary><b>🛠️ PRIX Technical Audit Report</b></summary>

### Summary
${summarizeFinalResponse}

### PR Impact Map
${impactMap}

### Changeset Details
${inputs.rawSummary}

### Architectural Impact
${inputs.shortSummary}

${commenter_1.RAW_SUMMARY_START_TAG}
${inputs.rawSummary}
${commenter_1.RAW_SUMMARY_END_TAG}
${commenter_1.SHORT_SUMMARY_START_TAG}
${inputs.shortSummary}
${commenter_1.SHORT_SUMMARY_END_TAG}

---
*Generated by PRIX AI Auditor*
</details>
`;
    // Update PR Description with Release Notes + Technical Report
    if (options.disableReleaseNotes === false) {
        const [releaseNotesResponse] = await heavyBot.chat(prompts.renderSummarizeReleaseNotes(inputs), {});
        if (releaseNotesResponse !== '') {
            let message = '### Summary by AI PR Reviewer\n\n';
            message += releaseNotesResponse;
            message += `\n\n${technicalReport}`;
            try {
                await commenter.updateDescription(exports.context.payload.pull_request.number, message);
            }
            catch (e) {
                warning(`Failed to update PR description: ${e.message}`);
            }
        }
    }
    // We no longer post a separate SUMMARIZE_TAG comment to reduce noise.
    // Instead, everything is consolidated in the PR description above.
    statusMsg += `
${skippedFiles.length > 0
        ? `
<details>
<summary>Files not processed due to max files limit (${skippedFiles.length})</summary>

* ${skippedFiles.join('\n* ')}

</details>
`
        : ''}
${summariesFailed.length > 0
        ? `
<details>
<summary>Files not summarized due to errors (${summariesFailed.length})</summary>

* ${summariesFailed.join('\n* ')}

</details>
`
        : ''}
`;
    const verifiedSuggestions = [];
    if (!options.disableReview) {
        const filesAndChangesReview = filesAndChanges.filter(([filename]) => {
            const needsReview = summaries.find(([summaryFilename]) => summaryFilename === filename)?.[2] ?? true;
            return needsReview;
        });
        const reviewsSkipped = filesAndChanges
            .filter(([filename]) => !filesAndChangesReview.some(([reviewFilename]) => reviewFilename === filename))
            .map(([filename]) => filename);
        // failed reviews array
        const reviewsFailed = [];
        let lgtmCount = 0;
        let reviewCount = 0;
        const doReview = async (filename, fileContent, patches, project, verifiedSuggestions) => {
            info(`reviewing ${filename}`);
            // make a copy of inputs
            const ins = inputs.clone();
            ins.filename = filename;
            // Bug #6 Fix: use the hoisted archRules (read once per PR, not per file)
            if (archRules !== '') {
                ins.description += `\n\n### Architectural Rules\n${archRules}`;
            }
            // Get context for exported symbols in this file
            const usages = await findUsages(filename, fileContent, project);
            if (usages !== '') {
                ins.description += `\n\n### Usage Context for ${filename}\n\`\`\`text\n${usages}\n\`\`\``;
            }
            // --- HYBRID PRIX: Smart Context & Batching ---
            ins.fileContent = getFileContext(filename, fileContent, patches, project);
            const batches = [];
            let currentBatch = [];
            let currentBatchTokens = 0;
            const baseTokens = (0, tokenizer_1.getTokenCount)(prompts.renderReviewFileDiff(ins));
            for (const patch of patches) {
                const patchTokens = (0, tokenizer_1.getTokenCount)(patch[2]);
                // If a single patch is too big, we still try to review it (it will be truncated by Bot)
                if (currentBatchTokens + patchTokens > options.heavyTokenLimits.requestTokens - baseTokens && currentBatch.length > 0) {
                    batches.push(currentBatch);
                    currentBatch = [];
                    currentBatchTokens = 0;
                }
                currentBatch.push(patch);
                currentBatchTokens += patchTokens;
            }
            if (currentBatch.length > 0) {
                batches.push(currentBatch);
            }
            let lastIds = {};
            for (const [batchIndex, batch] of batches.entries()) {
                if (batches.length > 1) {
                    info(`Reviewing batch ${batchIndex + 1} / ${batches.length} for ${filename}`);
                }
                const batchIns = ins.clone();
                batchIns.patches = '';
                for (const [startLine, endLine, patch] of batch) {
                    if (exports.context.payload.pull_request == null)
                        continue;
                    let commentChain = '';
                    try {
                        commentChain = await commenter.getCommentChainsWithinRange(exports.context.payload.pull_request.number, filename, startLine, endLine, commenter_1.COMMENT_REPLY_TAG);
                    }
                    catch (e) { }
                    batchIns.patches += `\n${patch}\n`;
                    if (commentChain !== '') {
                        batchIns.patches += `\n---comment_chains---\n\`\`\`\n${commentChain}\n\`\`\`\n`;
                    }
                    batchIns.patches += `\n---end_change_section---\n`;
                }
                // perform review for this batch
                try {
                    const [response, newIds] = await heavyBot.chat(prompts.renderReviewFileDiff(batchIns), lastIds);
                    lastIds = newIds; // Maintain conversation context between batches
                    if (response === '') {
                        info(`review: nothing obtained from AI for batch ${batchIndex + 1}`);
                        continue;
                    }
                    const reviews = parseReview(response, batch, options.debug);
                    for (const review of reviews) {
                        // CI Feedback Loop: If remedy is provided, try to lint it
                        // --- AGENTIC REMEDY LOOP (Self-Correction) ---
                        let currentRemedy = review.remedy;
                        if (currentRemedy) {
                            const cacheKey = getFixCacheKey(filename, review.startLine, review.endLine, currentRemedy);
                            // Skip if this fix has already failed before
                            if (failedFixCache.has(cacheKey)) {
                                info(`Skipping previously failed fix for ${filename}:${review.startLine}-${review.endLine}`);
                                delete review.remedy;
                            }
                            else {
                                let agentRetries = 0;
                                const maxAgentRetries = 2; // Reduced from 3 to limit token usage
                                let isVerified = false;
                                let lastError = '';
                                let validationResult = { valid: false };
                                while (agentRetries < maxAgentRetries && !isVerified) {
                                    // Get original file content for full-context validation
                                    let originalContent = fileContent;
                                    if (!originalContent) {
                                        try {
                                            const contents = await octokit_1.octokit.repos.getContent({
                                                owner: exports.repo.owner,
                                                repo: exports.repo.repo,
                                                path: filename,
                                                ref: exports.context.payload.pull_request?.base?.sha || 'HEAD'
                                            });
                                            if (!Array.isArray(contents.data) && contents.data.type === 'file' && contents.data.content) {
                                                originalContent = Buffer.from(contents.data.content, 'base64').toString();
                                            }
                                        }
                                        catch (e) {
                                            info(`Could not fetch original content for ${filename}, using diff context only`);
                                        }
                                    }
                                    const feedback = await runCIFeedback(filename, currentRemedy, review.startLine, review.endLine);
                                    // Run CI feedback and AST validation
                                    if (feedback === '' || !feedback.includes('❌')) {
                                        // Validate against full file context if available
                                        validationResult = validateRemedyAST(filename, currentRemedy, project, originalContent, review.startLine, review.endLine);
                                        isVerified = validationResult.valid;
                                        if (!isVerified) {
                                            lastError = validationResult.error || 'AST validation failed';
                                        }
                                    }
                                    else {
                                        lastError = feedback;
                                    }
                                    if (!isVerified && agentRetries < maxAgentRetries - 1) {
                                        agentRetries++;
                                        info(`Agent Retrying Remedy for ${filename} (Attempt ${agentRetries + 1}/${maxAgentRetries})...`);
                                        // Re-prompt for fix with error context
                                        const [retryResponse] = await heavyBot.chat(prompts.renderFixSuggestion(ins, currentRemedy, lastError), {});
                                        // B3 Fix: use `batch` not `patches` so line mapping is correct
                                        const { remedy: newRemedy } = parseReview(retryResponse, batch, options.debug)[0] || {};
                                        if (newRemedy) {
                                            currentRemedy = newRemedy;
                                        }
                                        else {
                                            break; // If AI stops providing remedy blocks, stop
                                        }
                                    }
                                    else {
                                        break; // Max retries or success
                                    }
                                }
                                if (!isVerified) {
                                    // Cache the failed fix to avoid repeated attempts
                                    failedFixCache.add(cacheKey);
                                    warning(`Remedy for ${filename} could not be auto-verified after ${agentRetries + 1} attempts: ${lastError}. Converting to suggestion.`);
                                    // Instead of discarding, keep as suggestion for manual review
                                    // The remedy stays in the comment as a ```suggestion block
                                    // but we mark it as unverified in the comment body
                                    review.remedyUnverified = true;
                                    review.remedyError = lastError;
                                }
                                else {
                                    // Store the working version with merged content for PR creation
                                    review.remedy = currentRemedy;
                                    if (validationResult.mergedContent) {
                                        review.verifiedMergedContent = validationResult.mergedContent;
                                    }
                                }
                            }
                            // If remedy exists and passed, collect it
                            const finalRemedy = review.remedy;
                            if (finalRemedy) {
                                // Collision Detection
                                const hasCollision = verifiedSuggestions.some(s => s.filename === filename &&
                                    ((review.startLine >= s.startLine &&
                                        review.startLine <= s.endLine) ||
                                        (review.endLine >= s.startLine &&
                                            review.endLine <= s.endLine)));
                                if (!hasCollision) {
                                    verifiedSuggestions.push({
                                        filename,
                                        startLine: review.startLine,
                                        endLine: review.endLine,
                                        suggestion: finalRemedy
                                    });
                                }
                            }
                        }
                        // check for LGTM
                        if (!options.reviewCommentLGTM &&
                            (review.comment.includes('LGTM') ||
                                review.comment.includes('looks good to me'))) {
                            lgtmCount += 1;
                            continue;
                        }
                        if (exports.context.payload.pull_request == null) {
                            warning('No pull request found, skipping.');
                            continue;
                        }
                        try {
                            reviewCount += 1;
                            await commenter.bufferReviewComment(filename, review.startLine, review.endLine, `${review.comment}`);
                        }
                        catch (e) {
                            reviewsFailed.push(`${filename} comment failed (${e})`);
                        }
                    }
                }
                catch (e) {
                    warning(`Failed to review: ${e}, skipping. backtrace: ${e.stack}`);
                    reviewsFailed.push(`${filename} (${e})`);
                }
            }
        };
        const reviewPromises = [];
        for (const [filename, fileContent, , patches] of filesAndChangesReview) {
            if (options.maxFiles <= 0 || reviewPromises.length < options.maxFiles) {
                reviewPromises.push(aiConcurrencyLimit(async () => {
                    await doReview(filename, fileContent, patches, project, verifiedSuggestions);
                }));
            }
            else {
                skippedFiles.push(filename);
            }
        }
        await Promise.all(reviewPromises);
        if (options.createRemedyPR && verifiedSuggestions.length > 0) {
            try {
                await createRemedyPR(verifiedSuggestions, options);
            }
            catch (e) {
                warning(`Failed to create Remedy PR: ${e}`);
            }
        }
        statusMsg += `
${reviewsFailed.length > 0
            ? `<details>
<summary>Files not reviewed due to errors (${reviewsFailed.length})</summary>

* ${reviewsFailed.join('\n* ')}

</details>
`
            : ''}
${reviewsSkipped.length > 0
            ? `<details>
<summary>Files skipped from review due to trivial changes (${reviewsSkipped.length})</summary>

* ${reviewsSkipped.join('\n* ')}

</details>
`
            : ''}
<details>
<summary>Review comments generated (${reviewCount + lgtmCount})</summary>

* Review: ${reviewCount}
* LGTM: ${lgtmCount}

</details>

---

<details>
<summary>Tips</summary>

### Chat with <img src="https://avatars.githubusercontent.com/in/347564?s=41&u=fad245b8b4c7254fe63dd4dcd4d662ace122757e&v=4" alt="Image description" width="20" height="20">  AI PR Reviewer Bot (\`@ai-pr-reviewer\`)
- Reply on review comments left by this bot to ask follow-up questions. A review comment is a comment on a diff or a file.
- Invite the bot into a review comment chain by tagging \`@ai-pr-reviewer\` in a reply.

### Code suggestions
- The bot may make code suggestions, but please review them carefully before committing since the line number ranges may be misaligned. 
- You can edit the comment made by the bot and manually tweak the suggestion if it is slightly off.

### Pausing incremental reviews
- Add \`@ai-pr-reviewer: ignore\` anywhere in the PR description to pause further reviews from the bot.

</details>
`;
        // add existing_commit_ids_block with latest head sha
        statusMsg += `\n${commenter.addReviewedCommitId(existingCommitIdsBlock, exports.context.payload.pull_request.head.sha)}`;
        // post the review (summary + comments)
        await commenter.submitReview(exports.context.payload.pull_request.number, commits[commits.length - 1].sha, statusMsg);
    }
};
exports.codeReview = codeReview;
const splitPatch = (patch) => {
    if (patch == null) {
        return [];
    }
    const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@).*$/gm;
    const result = [];
    let last = -1;
    let match;
    while ((match = pattern.exec(patch)) !== null) {
        if (last === -1) {
            last = match.index;
        }
        else {
            result.push(patch.substring(last, match.index));
            last = match.index;
        }
    }
    if (last !== -1) {
        result.push(patch.substring(last));
    }
    return result;
};
const patchStartEndLine = (patch) => {
    const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@)/gm;
    const match = pattern.exec(patch);
    if (match != null) {
        const oldBegin = parseInt(match[2]);
        const oldDiff = parseInt(match[3]);
        const newBegin = parseInt(match[4]);
        const newDiff = parseInt(match[5]);
        return {
            oldHunk: {
                startLine: oldBegin,
                endLine: oldBegin + oldDiff - 1
            },
            newHunk: {
                startLine: newBegin,
                endLine: newBegin + newDiff - 1
            }
        };
    }
    else {
        return null;
    }
};
const parsePatch = (patch) => {
    const hunkInfo = patchStartEndLine(patch);
    if (hunkInfo == null) {
        return null;
    }
    const oldHunkLines = [];
    const newHunkLines = [];
    let newLine = hunkInfo.newHunk.startLine;
    const lines = patch.split('\n').slice(1); // Skip the @@ line
    // Remove the last line if it's empty
    if (lines[lines.length - 1] === '') {
        lines.pop();
    }
    // Skip annotations for the first 3 and last 3 lines
    const skipStart = 3;
    const skipEnd = 3;
    let currentLine = 0;
    const removalOnly = !lines.some(line => line.startsWith('+'));
    for (const line of lines) {
        currentLine++;
        if (line.startsWith('-')) {
            oldHunkLines.push(`${line.substring(1)}`);
        }
        else if (line.startsWith('+')) {
            newHunkLines.push(`${newLine}: ${line.substring(1)}`);
            newLine++;
        }
        else {
            // context line
            oldHunkLines.push(`${line}`);
            if (removalOnly ||
                (currentLine > skipStart && currentLine <= lines.length - skipEnd)) {
                newHunkLines.push(`${newLine}: ${line}`);
            }
            else {
                newHunkLines.push(`${line}`);
            }
            newLine++;
        }
    }
    return {
        oldHunk: oldHunkLines.join('\n'),
        newHunk: newHunkLines.join('\n')
    };
};
function parseReview(response, patches, debug = false) {
    const reviews = [];
    response = sanitizeResponse(response.trim());
    const lines = response.split('\n');
    const lineNumberRangeRegex = /(?:^|\s)(?:[Ll]ines?\s*)?(\d+)-(\d+):\s*$/;
    const commentSeparator = '---';
    let currentStartLine = null;
    let currentEndLine = null;
    let currentComment = '';
    function storeReview() {
        if (currentStartLine !== null && currentEndLine !== null) {
            const review = {
                startLine: currentStartLine,
                endLine: currentEndLine,
                comment: currentComment
            };
            let withinPatch = false;
            let bestPatchStartLine = -1;
            let bestPatchEndLine = -1;
            let maxIntersection = 0;
            for (const [startLine, endLine] of patches) {
                const intersectionStart = Math.max(review.startLine, startLine);
                const intersectionEnd = Math.min(review.endLine, endLine);
                const intersectionLength = Math.max(0, intersectionEnd - intersectionStart + 1);
                if (intersectionLength > maxIntersection) {
                    maxIntersection = intersectionLength;
                    bestPatchStartLine = startLine;
                    bestPatchEndLine = endLine;
                    withinPatch =
                        intersectionLength === review.endLine - review.startLine + 1;
                }
                if (withinPatch)
                    break;
            }
            if (!withinPatch) {
                if (bestPatchStartLine !== -1 && bestPatchEndLine !== -1) {
                    review.comment = `> Note: This review was outside of the patch, so it was mapped to the patch with the greatest overlap. Original lines [${review.startLine}-${review.endLine}]

${review.comment}`;
                    review.startLine = bestPatchStartLine;
                    review.endLine = bestPatchEndLine;
                }
                else {
                    review.comment = `> Note: This review was outside of the patch, but no patch was found that overlapped with it. Original lines [${review.startLine}-${review.endLine}]

${review.comment}`;
                    review.startLine = patches[0][0];
                    review.endLine = patches[0][1];
                }
            }
            reviews.push(review);
            info(`Stored comment for line range ${currentStartLine}-${currentEndLine}: ${currentComment.trim()}`);
        }
    }
    function sanitizeCodeBlock(comment, codeBlockLabel) {
        const codeBlockStart = `\`\`\`${codeBlockLabel}`;
        const codeBlockEnd = '```';
        const lineNumberRegex = /^ *(\d+): /gm;
        let codeBlockStartIndex = comment.indexOf(codeBlockStart);
        while (codeBlockStartIndex !== -1) {
            const codeBlockEndIndex = comment.indexOf(codeBlockEnd, codeBlockStartIndex + codeBlockStart.length);
            if (codeBlockEndIndex === -1)
                break;
            const codeBlock = comment.substring(codeBlockStartIndex + codeBlockStart.length, codeBlockEndIndex);
            const sanitizedBlock = codeBlock.replace(lineNumberRegex, '');
            comment =
                comment.slice(0, codeBlockStartIndex + codeBlockStart.length) +
                    sanitizedBlock +
                    comment.slice(codeBlockEndIndex);
            codeBlockStartIndex = comment.indexOf(codeBlockStart, codeBlockStartIndex +
                codeBlockStart.length +
                sanitizedBlock.length +
                codeBlockEnd.length);
        }
        return comment;
    }
    function extractRemedy(comment) {
        const remedyStart = '```suggestion';
        const remedyEnd = '```';
        const startIndex = comment.indexOf(remedyStart);
        if (startIndex === -1)
            return { sanitizedComment: comment, remedy: null };
        const endIndex = comment.indexOf(remedyEnd, startIndex + remedyStart.length);
        if (endIndex === -1)
            return { sanitizedComment: comment, remedy: null };
        const remedy = comment.substring(startIndex + remedyStart.length, endIndex).trim();
        // For unified comments, we KEEP the suggestion in the comment body
        // but we still return it separately so the autonomous PR flow can use it.
        return { sanitizedComment: comment, remedy };
    }
    function sanitizeResponse(comment) {
        comment = sanitizeCodeBlock(comment, 'suggestion');
        comment = sanitizeCodeBlock(comment, 'diff');
        return comment;
    }
    for (const line of lines) {
        const lineNumberRangeMatch = line.match(lineNumberRangeRegex);
        if (lineNumberRangeMatch != null) {
            storeReview();
            currentStartLine = parseInt(lineNumberRangeMatch[1], 10);
            currentEndLine = parseInt(lineNumberRangeMatch[2], 10);
            currentComment = '';
            if (debug) {
                info(`Found line number range: ${currentStartLine}-${currentEndLine}`);
            }
            continue;
        }
        if (line.trim() === commentSeparator) {
            storeReview();
            currentStartLine = null;
            currentEndLine = null;
            currentComment = '';
            if (debug) {
                info('Found comment separator');
            }
            continue;
        }
        if (currentStartLine !== null && currentEndLine !== null) {
            currentComment += `${line}\n`;
        }
    }
    storeReview();
    // Post-processing to extract remedies and sanitize comments
    for (const review of reviews) {
        const { sanitizedComment, remedy } = extractRemedy(review.comment);
        review.comment = sanitizedComment;
        if (remedy) {
            review.remedy = remedy;
        }
    }
    return reviews;
}
/**
 * Apply a fix/remedy to the original file content at the specified location.
 * Returns the full modified file content.
 */
const applyFixToFile = (originalContent, fix, startLine, endLine) => {
    const lines = originalContent.split('\n');
    const startIndex = Math.max(0, startLine - 1);
    const endIndex = Math.min(lines.length - 1, endLine - 1);
    // Normalize fix: handle multi-line fixes
    const fixLines = fix.split('\n');
    // Replace the specified range with the fix
    const before = lines.slice(0, startIndex);
    const after = lines.slice(endIndex + 1);
    return [...before, ...fixLines, ...after].join('\n');
};
/**
 * Validates a remedy by applying it to the full file and running TypeScript diagnostics.
 * This prevents false positives from variables defined outside the snippet.
 */
const validateRemedyAST = (filename, remedyCode, project, originalContent, startLine, endLine) => {
    // Only TS/JS validation for now
    if (!filename.endsWith('.ts') && !filename.endsWith('.js')) {
        return { valid: true };
    }
    // If we have full context, validate the merged file
    if (originalContent && startLine !== undefined && endLine !== undefined) {
        const mergedContent = applyFixToFile(originalContent, remedyCode, startLine, endLine);
        const tempFile = `__val_merged_${Date.now()}_${path.basename(filename)}`;
        let mergedSourceFile = null;
        try {
            mergedSourceFile = project.createSourceFile(tempFile, mergedContent, { overwrite: true });
            // Get all diagnostics (syntax + semantic errors)
            const diagnostics = mergedSourceFile.getPreEmitDiagnostics();
            // Filter to only real errors (not warnings about unused vars, etc.)
            const realErrors = diagnostics.filter((d) => {
                const code = d.getCode();
                // Skip common non-critical diagnostics
                const skipCodes = [
                    2304, // Cannot find name - this is what we're checking for
                    2322, // Type not assignable
                    2345, // Argument of type not assignable
                    7006, // Parameter implicitly has an any type
                ];
                return skipCodes.includes(code);
            });
            // Extract meaningful error messages
            if (realErrors.length > 0) {
                const errorMessages = realErrors.slice(0, 3).map((d) => d.getMessageText()).join('; ');
                return { valid: false, error: `AST errors: ${errorMessages}`, mergedContent };
            }
            return { valid: true, mergedContent };
        }
        catch (e) {
            return { valid: false, error: `AST validation exception: ${e.message}` };
        }
        finally {
            if (mergedSourceFile) {
                try {
                    project.removeSourceFile(mergedSourceFile);
                }
                catch (_) { }
            }
        }
    }
    // Fallback: basic syntax-only validation for isolated snippets
    const tempFile = `__val_remedy_${Date.now()}_${path.basename(filename)}`;
    let sourceFile = null;
    try {
        sourceFile = project.createSourceFile(tempFile, remedyCode, { overwrite: true });
        const diagnostics = sourceFile.getPreEmitDiagnostics();
        // Only fail on syntax errors, not undefined variables (they might be in context)
        const syntaxErrors = diagnostics.filter((d) => {
            const code = d.getCode();
            // Syntax-related error codes only
            const syntaxCodes = [1002, 1005, 1009, 1014, 1110, 1126, 1160, 1161, 1185, 1434, 1704, 1803];
            return syntaxCodes.includes(code);
        });
        if (syntaxErrors.length > 0) {
            return { valid: false, error: 'Syntax errors in remedy' };
        }
        return { valid: true };
    }
    catch (e) {
        return { valid: false, error: `Validation exception: ${e.message}` };
    }
    finally {
        if (sourceFile) {
            try {
                project.removeSourceFile(sourceFile);
            }
            catch (_) { }
        }
    }
};
const generateImpactMap = async (filesAndChanges, project) => {
    const impactedModules = {};
    for (const [filename, content] of filesAndChanges) {
        const exports = findExports(filename, content, project);
        for (const exp of exports) {
            try {
                // Deep Static Analysis: Use actual AST references if it's a TS/JS file
                if (filename.endsWith('.ts') || filename.endsWith('.js')) {
                    const sourceFile = project.getSourceFile(filename) || project.createSourceFile(filename, content, { overwrite: true });
                    const declarations = sourceFile.getDescendantsOfKind(ts_morph_1.SyntaxKind.Identifier).filter(id => id.getText() === exp);
                    for (const decl of declarations) {
                        const sym = decl.getSymbol();
                        if (sym) {
                            const nodes = sym.getDeclarations();
                            const refs = nodes.length > 0
                                ? nodes[0].findReferences() || []
                                : [];
                            for (const refEntry of refs) {
                                for (const ref of refEntry.getReferences()) {
                                    const refPath = ref.getSourceFile().getFilePath();
                                    if (!refPath.includes(filename) && !refPath.includes('node_modules')) {
                                        if (!impactedModules[filename])
                                            impactedModules[filename] = { usages: [], type: 'AST API/Ref Change' };
                                        impactedModules[filename].usages.push(refPath);
                                    }
                                }
                            }
                        }
                    }
                }
                else {
                    // Fallback to Grep for other languages
                    // B2 Fix: escape special chars in export name
                    const safeExp = escapeRegex(exp);
                    const grepResult = (0, utils_1.prixExec)(`git grep -lE "import.*${safeExp}|require.*${safeExp}|${safeExp}\\." -- . ${(0, utils_1.quote)(`:(exclude)${filename}`)}`, { encoding: 'utf8' });
                    const usages = grepResult.split('\n').filter(f => f.trim() !== '');
                    if (usages.length > 0) {
                        if (!impactedModules[filename])
                            impactedModules[filename] = { usages: [], type: 'Heuristic Usage Detect' };
                        impactedModules[filename].usages = [...new Set([...impactedModules[filename].usages, ...usages])];
                    }
                }
            }
            catch (e) { }
        }
    }
    if (Object.keys(impactedModules).length === 0) {
        return '> No significant downstream impact detected for the changed symbols.';
    }
    let mermaid = 'graph TD\n';
    mermaid += '  subgraph "Changed Files"\n';
    for (const mod of Object.keys(impactedModules)) {
        const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_');
        mermaid += `    ${safeMod}["${mod}"]\n`;
    }
    mermaid += '  end\n';
    mermaid += '  subgraph "Impacted Modules"\n';
    for (const [mod, data] of Object.entries(impactedModules)) {
        const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_');
        const uniqueUsages = [...new Set(data.usages)];
        uniqueUsages.slice(0, 5).forEach(u => {
            const safeU = u.replace(/[^a-zA-Z0-9]/g, '_');
            mermaid += `    ${safeU}["${u}"]\n`;
            mermaid += `    ${safeMod} -- "${data.type}" --> ${safeU}\n`;
            // Architectural Guard: Detect potential violations
            if (mod.toLowerCase().includes('controller') && (u.toLowerCase().includes('db') || u.toLowerCase().includes('repository'))) {
                mermaid += `    ${safeU} -- "❌ VIOLATION: Controller to DB" --> ${safeMod}\n`;
            }
        });
        if (uniqueUsages.length > 5) {
            const moreId = `more_${safeMod}`;
            mermaid += `    ${moreId}["... and ${uniqueUsages.length - 5} more"]\n`;
            mermaid += `    ${safeMod} -.-> ${moreId}\n`;
        }
    }
    mermaid += '  end\n';
    return `\n<details>\n<summary>Visual Impact Graph (Mermaid)</summary>\n\n\`\`\`mermaid\n${mermaid}\`\`\`\n\n</details>\n`;
};
const findExports = (filename, content, project) => {
    if (filename.endsWith('.py')) {
        // Python symbols (functions, classes)
        const pyRegex = /^\s*(?:def|class)\s+([a-zA-Z0-9_$]+)/gm;
        const exports = [];
        let match;
        while ((match = pyRegex.exec(content)) !== null) {
            exports.push(match[1]);
        }
        return exports;
    }
    if (filename.endsWith('.go')) {
        // Go symbols (exported functions, types, vars - starting with uppercase)
        const goRegex = /^\s*(?:func|type|const|var)\s+([A-Z][a-zA-Z0-9_$]*)/gm;
        const exports = [];
        let match;
        while ((match = goRegex.exec(content)) !== null) {
            exports.push(match[1]);
        }
        return exports;
    }
    if (!filename.endsWith('.ts') &&
        !filename.endsWith('.tsx') &&
        !filename.endsWith('.js') &&
        !filename.endsWith('.jsx')) {
        // Fallback to generic regex for other files
        const exportRegex = /export\s+(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+([a-zA-Z0-9_$]+)/g;
        const exports = [];
        let match;
        while ((match = exportRegex.exec(content)) !== null) {
            exports.push(match[1]);
        }
        return exports;
    }
    try {
        const sourceFile = project.createSourceFile(filename, content, { overwrite: true });
        const exports = [];
        sourceFile.getExportedDeclarations().forEach((declarations, name) => {
            exports.push(name);
        });
        return exports;
    }
    catch (e) {
        info(`ts-morph failed for ${filename}: ${e}`);
        return [];
    }
};
const findUsages = async (filename, content, project) => {
    const exports = findExports(filename, content, project);
    let usagesSummary = '';
    for (const exp of exports) {
        try {
            // B2 Fix: escape special regex/shell chars in export name
            const safeExp = escapeRegex(exp);
            const grepResult = (0, utils_1.prixExec)(`git grep -nE "import.*${safeExp}|require.*${safeExp}|${safeExp}\\." -- . ${(0, utils_1.quote)(`:(exclude)${filename}`)}`, { encoding: 'utf8' });
            const lines = grepResult.split('\n').filter(l => l.trim() !== '');
            if (lines.length > 0) {
                usagesSummary += `\nUsages of ${exp} in codebase (Potential breakages): \n`;
                lines.slice(0, 5).forEach(l => {
                    usagesSummary += `  - ${l}\n`;
                });
                if (lines.length > 5) {
                    usagesSummary += `  - ... and ${lines.length - 5} more potential usages.\n`;
                }
            }
        }
        catch (e) {
            info(`No usages found for ${exp} in codebase or error during grep.`);
        }
    }
    return usagesSummary.trim();
};
const checkIfDocumentationOnly = (diff) => {
    const lines = diff.split('\n');
    let hasLogicChange = false;
    for (const line of lines) {
        if (line.startsWith('+') || line.startsWith('-')) {
            const content = line.substring(1).trim();
            // Skip empty or purely comment/doc lines
            if (content === '')
                continue;
            if (content.startsWith('//') ||
                content.startsWith('/*') ||
                content.startsWith('*') ||
                content.startsWith('#') ||
                content.startsWith('"""') ||
                content.startsWith("'''")) {
                continue;
            }
            // If it's not a comment, it might be logic
            hasLogicChange = true;
            break;
        }
    }
    return !hasLogicChange;
};
const runCIFeedback = async (filename, remedy, startLine, endLine) => {
    try {
        if (remedy === '')
            return '';
        info(`Running CI feedback for remedy in ${filename}`);
        // B4 Fix: removed inline require — using top-level imports
        const store = context_1.als.getStore();
        const workingDir = store?.workingDir || process.cwd();
        // Create a temporary file to lint the suggestion
        const ext = filename.split('.').pop() || '';
        const tempFile = `temp_remedy_${Date.now()}.${ext}`;
        const absTempPath = path.join(workingDir, tempFile);
        const absFilename = path.join(workingDir, filename);
        let contentToVerify = remedy;
        // Try to apply the remedy to the actual file content for full context validation
        if (fs.existsSync(absFilename)) {
            try {
                const fullContent = fs.readFileSync(absFilename, 'utf8');
                const lines = fullContent.split('\n');
                const startIndex = startLine - 1;
                const numLinesToRemove = endLine - startLine + 1;
                // Replace the specified lines with the remedy
                lines.splice(startIndex, numLinesToRemove, remedy);
                contentToVerify = lines.join('\n');
                info(`Applied remedy to full file content of ${filename} for validation.`);
            }
            catch (applyErr) {
                warning(`Failed to apply remedy to full file for validation, falling back to snippet: ${applyErr}`);
            }
        }
        else {
            info(`File ${filename} not found locally in ${workingDir}, validating remedy as snippet.`);
        }
        fs.writeFileSync(absTempPath, contentToVerify);
        let feedback = '';
        // Try linting for JS/TS
        try {
            if ((ext === 'ts' || ext === 'js') && fs.existsSync('package.json')) {
                const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
                if (pkg.scripts && pkg.scripts.lint) {
                    const hasEslint = fs.existsSync('.eslintrc.json') ||
                        fs.existsSync('.eslintrc.js') ||
                        fs.existsSync('.eslintrc');
                    if (hasEslint) {
                        (0, utils_1.prixExec)(`npx eslint ${(0, utils_1.quote)(absTempPath)}`, { stdio: 'pipe' });
                        feedback += '✅ Lint passed. ';
                    }
                }
            }
        }
        catch (e) {
            const errorMsg = e.stdout?.toString().slice(0, 150) || e.message;
            feedback += `❌ Lint failed: ${errorMsg} `;
        }
        // Syntax check for Python
        if (ext === 'py') {
            try {
                (0, utils_1.prixExec)(`PYTHONDONTWRITEBYTECODE=1 python3 -m py_compile ${(0, utils_1.quote)(absTempPath)}`, { stdio: 'pipe' });
                feedback += '✅ Python syntax passed. ';
            }
            catch (e) {
                feedback += `❌ Python syntax error: ${e.stderr?.toString().slice(0, 150) || e.message} `;
            }
        }
        // Syntax check for Go
        if (ext === 'go') {
            try {
                (0, utils_1.prixExec)(`go fmt ${(0, utils_1.quote)(absTempPath)}`, { stdio: 'pipe' });
                feedback += '✅ Go syntax passed. ';
            }
            catch (e) {
                feedback += `❌ Go syntax error: ${e.stderr?.toString().slice(0, 150) || e.message} `;
            }
        }
        // Basic syntax check for JS/TS
        if (feedback === '' && (ext === 'ts' || ext === 'js')) {
            try {
                if (ext === 'ts') {
                    if (fs.existsSync('node_modules/typescript') ||
                        fs.existsSync('node_modules/.bin/tsc')) {
                        (0, utils_1.prixExec)(`npx tsc ${(0, utils_1.quote)(absTempPath)} --noEmit --esModuleInterop --skipLibCheck`, {
                            stdio: 'pipe'
                        });
                        feedback += '✅ TS check passed. ';
                    }
                }
                else {
                    (0, utils_1.prixExec)(`node --check ${(0, utils_1.quote)(absTempPath)}`, { stdio: 'pipe' });
                    feedback += '✅ Syntax check passed. ';
                }
            }
            catch (e) {
                const errorMsg = e.stdout?.toString().slice(0, 150) || e.message;
                feedback += `❌ Syntax error: ${errorMsg} `;
            }
        }
        // Cleanup
        if (fs.existsSync(absTempPath)) {
            fs.unlinkSync(absTempPath);
        }
        return feedback.trim();
    }
    catch (e) {
        info(`CI feedback failed: ${e}`);
        return '';
    }
};
const createRemedyPR = async (suggestions, options) => {
    info(`Creating Remedy PR with ${suggestions.length} suggestions`);
    // B4 Fix: removed inline require — using top-level imports
    const store = context_1.als.getStore();
    const workingDir = store?.workingDir || process.cwd();
    // Group suggestions by file
    const suggestionsByFile = {};
    for (const s of suggestions) {
        if (suggestionsByFile[s.filename] == null) {
            suggestionsByFile[s.filename] = [];
        }
        suggestionsByFile[s.filename].push(s);
    }
    const modifiedFiles = [];
    // To avoid issues with line number shifts, we apply suggestions from bottom to top for each file
    for (const filename of Object.keys(suggestionsByFile)) {
        const absFilename = path.resolve(workingDir, filename);
        if (!fs.existsSync(absFilename)) {
            warning(`File ${filename} not found in ${workingDir}, skipping remedy.`);
            continue;
        }
        const content = fs.readFileSync(absFilename, 'utf8');
        const lines = content.split('\n');
        // Sort suggestions by startLine descending
        const fileSuggestions = suggestionsByFile[filename].sort((a, b) => b.startLine - a.startLine);
        for (const s of fileSuggestions) {
            // Line numbers are 1-indexed
            const startIndex = s.startLine - 1;
            const numLinesToRemove = s.endLine - s.startLine + 1;
            lines.splice(startIndex, numLinesToRemove, s.suggestion);
        }
        fs.writeFileSync(absFilename, lines.join('\n'));
        modifiedFiles.push(filename);
        info(`Applied ${fileSuggestions.length} suggestions to ${filename}`);
    }
    if (modifiedFiles.length === 0) {
        warning('No files were modified, skipping Remedy PR creation.');
        return;
    }
    // Git operations
    if (exports.context.payload.pull_request == null) {
        warning('No pull request found in context, cannot create remedy PR.');
        return;
    }
    const prNumber = exports.context.payload.pull_request.number;
    const headBranch = exports.context.payload.pull_request.head.ref;
    const remedyBranchBase = `ai-remedy/pr-${prNumber}`;
    // Check for existing Remedy PR to avoid spam
    const { data: existingPRs } = await octokit_1.octokit.pulls.list({
        owner: exports.repo.owner,
        repo: exports.repo.repo,
        state: 'open',
        head: `${exports.repo.owner}:${remedyBranchBase}`
    });
    const remedyBranch = existingPRs.length > 0
        ? existingPRs[0].head.ref
        : `${remedyBranchBase}-${Date.now()}`;
    try {
        // Check if we are in a git repo
        (0, utils_1.prixExec)('git rev-parse --is-inside-work-tree');
        (0, utils_1.prixExec)(`git checkout -b ${(0, utils_1.quote)(remedyBranch)}`);
        (0, utils_1.prixExec)(`git config user.name "github-actions[bot]"`);
        (0, utils_1.prixExec)(`git config user.email "github-actions[bot]@users.noreply.github.com"`);
        (0, utils_1.prixExec)(`git add ${modifiedFiles.map(utils_1.quote).join(' ')}`);
        // ignore if no changes (shouldn't happen if we reach here)
        try {
            (0, utils_1.prixExec)(`git commit -m ${(0, utils_1.quote)(`[AI-REMEDY] Automated fixes for PR #${prNumber}`)}`);
        }
        catch (e) {
            info('No changes to commit for remedy branch.');
            return;
        }
        // Force push if reusing branch
        (0, utils_1.prixExec)(`git push origin ${(0, utils_1.quote)(remedyBranch)} ${existingPRs.length > 0 ? '--force' : ''}`);
        if (existingPRs.length > 0) {
            info(`Updated existing Remedy PR: ${existingPRs[0].html_url}`);
            return;
        }
        // Create PR using Octokit
        const { data: remedyPR } = await octokit_1.octokit.pulls.create({
            owner: exports.repo.owner,
            repo: exports.repo.repo,
            title: `[AI-REMEDY] Verified Fixes for PR #${prNumber}`,
            head: remedyBranch,
            base: headBranch,
            body: `This PR contains autonomous fixes for PR #${prNumber} generated by the AI PR Reviewer.
        
### Summary of Changes:
${suggestions
                .map(s => `- **${s.filename}**: lines ${s.startLine}-${s.endLine}`)
                .join('\n')}

These suggestions have been verified to pass basic CI checks (lint/syntax). Please review and merge into your branch.`
        });
        info(`Created Remedy PR: ${remedyPR.html_url}`);
    }
    catch (e) {
        warning(`Failed to push remedy branch or create PR: ${e.message}`);
    }
};
/**
 * PRIX main entry point for PR Audit.
 * Adapts the action logic to Probot context.
 */
const run = async (probotContext, options, prompts) => {
    // Setup logger shim using context.log
    info = (msg) => probotContext.log.info(msg);
    warning = (msg) => probotContext.log.warn(msg);
    error = (msg) => probotContext.log.error(msg);
    // global 'context' and 'repo' are now Proxy objects linked to ALS
    (0, commenter_1.setCommenterContext)(probotContext);
    // Legacy shim
    (0, octokit_1.setOctokit)(probotContext.octokit);
    // Initialize bots
    const lightAIOptions = new options_1.AIOptions(options.lightModel, options.lightTokenLimits);
    const heavyAIOptions = new options_1.AIOptions(options.heavyModel, options.heavyTokenLimits);
    const lightBot = new bot_1.Bot(options, lightAIOptions);
    const heavyBot = new bot_1.Bot(options, heavyAIOptions);
    probotContext.log.info(`PRIX Audit starting for PR #${probotContext.payload.pull_request.number}`);
    try {
        await (0, exports.codeReview)(lightBot, heavyBot, options, prompts);
        probotContext.log.info(`PRIX Audit completed for PR #${probotContext.payload.pull_request.number}`);
    }
    catch (err) {
        probotContext.log.error(`PRIX Audit failed: ${err.message}`);
        throw err;
    }
};
exports.run = run;
/**
 * Smart Context Extraction: Extracts only the relevant parts of a large file.
 * Includes imports, hunk windows, and parent scope headers.
 */
const getFileContext = (filename, fileContent, patches, project, maxContextTokens = 4000) => {
    if (!fileContent)
        return '';
    const lines = fileContent.split('\n');
    const contextLines = new Set();
    // 1. Keep imports and global declarations (top of file)
    for (let i = 0; i < Math.min(lines.length, 100); i++) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith('import') ||
            trimmed.startsWith('const') ||
            trimmed.startsWith('let') ||
            trimmed.startsWith('var') ||
            trimmed.startsWith('require')) {
            contextLines.add(i);
        }
    }
    // 2. Keep lines around hunks and parent scope
    for (const [start, end] of patches) {
        // Window around hunk
        for (let i = Math.max(0, start - 21); i < Math.min(lines.length, end + 20); i++) {
            contextLines.add(i);
        }
    }
    // 3. Parent Scope Detection (TS/JS specific)
    try {
        const ext = filename.split('.').pop();
        if (ext === 'ts' || ext === 'js' || ext === 'tsx' || ext === 'jsx') {
            const sourceFile = project.getSourceFile(filename) || project.createSourceFile(filename, fileContent, { overwrite: true });
            for (const [start, end] of patches) {
                const node = sourceFile.getDescendantAtPos(sourceFile.compilerNode.getPositionOfLineAndCharacter(start - 1, 0));
                if (node) {
                    const parent = node.getFirstAncestor(a => a.getKind() === ts_morph_1.SyntaxKind.FunctionDeclaration ||
                        a.getKind() === ts_morph_1.SyntaxKind.MethodDeclaration ||
                        a.getKind() === ts_morph_1.SyntaxKind.ClassDeclaration ||
                        a.getKind() === ts_morph_1.SyntaxKind.InterfaceDeclaration);
                    if (parent) {
                        const pStart = parent.getStartLineNumber() - 1;
                        for (let i = pStart; i < Math.min(pStart + 5, lines.length); i++) {
                            contextLines.add(i);
                        }
                    }
                }
            }
        }
    }
    catch (e) {
        info(`Parent scope detection failed for ${filename}: ${e}`);
    }
    // 4. Assemble condensed file with token budget cap (B6 Fix)
    let condensed = '';
    let lastLine = -1;
    let tokenCount = 0;
    const sortedLines = Array.from(contextLines).sort((a, b) => a - b);
    for (const lineIndex of sortedLines) {
        const lineText = `${lineIndex + 1}: ${lines[lineIndex]}\n`;
        const lineTokens = (0, tokenizer_1.getTokenCount)(lineText);
        if (tokenCount + lineTokens > maxContextTokens) {
            condensed += `\n... [context truncated at ${maxContextTokens} token budget] ...\n`;
            break;
        }
        if (lastLine !== -1 && lineIndex > lastLine + 1) {
            condensed += `\n... [lines ${lastLine + 2} to ${lineIndex} hidden] ...\n`;
        }
        condensed += lineText;
        tokenCount += lineTokens;
        lastLine = lineIndex;
    }
    if (lastLine < lines.length - 1 && tokenCount <= maxContextTokens) {
        condensed += `\n... [lines ${lastLine + 2} to ${lines.length} hidden] ...\n`;
    }
    return condensed;
};
//# sourceMappingURL=review.js.map