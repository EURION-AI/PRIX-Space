"use strict";
/**
 * API-based Patch Applicator for AI Autofix
 *
 * Applies patches using GitHub Contents API instead of local filesystem.
 * No git clone required - direct file modification via API.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.applyPatchAPI = void 0;
exports.rollbackPatchAPI = rollbackPatchAPI;
const ts_morph_1 = require("ts-morph");
/**
 * Apply a patch using GitHub Contents API
 */
const applyPatchAPI = async (apiCheckout, request) => {
    try {
        console.log(`[PATCH] Applying to ${request.filename}`);
        // Get current file content
        const currentFile = await apiCheckout.getFile(request.filename);
        const originalLines = currentFile.content.split('\n');
        // Apply the patch
        let modifiedContent;
        if (request.functionStartLine && request.functionEndLine) {
            // Function-level replacement
            const startIdx = Math.max(0, request.functionStartLine - 1);
            const endIdx = Math.min(originalLines.length, request.functionEndLine);
            const before = originalLines.slice(0, startIdx);
            const after = originalLines.slice(endIdx);
            modifiedContent = [
                ...before,
                ...request.newCode.split('\n'),
                ...after
            ].join('\n');
        }
        else if (request.lineStart && request.lineEnd) {
            // Line-level replacement
            const startIdx = Math.max(0, request.lineStart - 1);
            const endIdx = Math.min(originalLines.length, request.lineEnd);
            const before = originalLines.slice(0, startIdx);
            const after = originalLines.slice(endIdx);
            modifiedContent = [
                ...before,
                ...request.newCode.split('\n'),
                ...after
            ].join('\n');
        }
        else {
            throw new Error('Invalid patch request: must specify either function or line range');
        }
        // Verify the patch doesn't introduce syntax errors
        const project = new ts_morph_1.Project({ useInMemoryFileSystem: true });
        const ext = request.filename.endsWith('.tsx') ? '.tsx' : '.ts';
        const sourceFile = project.createSourceFile(`temp${ext}`, modifiedContent);
        const diagnostics = sourceFile.getPreEmitDiagnostics();
        const hasSyntaxErrors = diagnostics.some(d => d.getCategory() === ts_morph_1.DiagnosticCategory.Error);
        if (hasSyntaxErrors) {
            throw new Error('Generated patch introduces syntax errors and was aborted for safety.');
        }
        // Commit the change via API
        const commitMessage = `Fix: ${request.functionName || 'code issue'} in ${request.filename}`;
        const commitSha = await apiCheckout.updateFile(request.filename, modifiedContent, commitMessage);
        console.log(`[PATCH] ✓ Successfully applied patch to ${request.filename}`);
        return {
            success: true,
            originalContent: currentFile.content,
            modifiedContent,
            commitSha,
            appliedStartLine: request.functionStartLine || request.lineStart,
            appliedEndLine: request.functionEndLine || request.lineEnd,
            // Set aliases for compatibility
            originalCode: currentFile.content,
            patchedCode: modifiedContent
        };
    }
    catch (error) {
        return {
            success: false,
            error: `Patch application failed: ${error}`
        };
    }
};
exports.applyPatchAPI = applyPatchAPI;
/**
 * Rollback a patch using GitHub Contents API
 */
async function rollbackPatchAPI(apiCheckout, filename, originalContent, commitSha) {
    try {
        console.log(`[ROLLBACK] Rolling back ${filename}`);
        // Restore original content
        const commitMessage = `Rollback: Restore ${filename} to previous state`;
        const newCommitSha = await apiCheckout.updateFile(filename, originalContent, commitMessage);
        console.log(`[ROLLBACK] ✓ Successfully rolled back ${filename}`);
        return {
            success: true,
            commitSha: newCommitSha
        };
    }
    catch (error) {
        return {
            success: false,
            error: `Rollback failed: ${error}`
        };
    }
}
//# sourceMappingURL=api-patch-applicator.js.map