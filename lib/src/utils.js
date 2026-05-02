"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.quote = exports.sleep = exports.prixExec = void 0;
const child_process_1 = require("child_process");
const context_1 = require("./context");
/**
 * Executes a shell command using the current context's working directory.
 * Thread-safe for Probot.
 */
const prixExec = (command, options = {}) => {
    const context = context_1.als.getStore();
    const cwd = options.cwd || context?.workingDir || process.cwd();
    const result = (0, child_process_1.execSync)(command, {
        ...options,
        cwd,
        encoding: 'utf8'
    });
    return result ? result.toString() : '';
};
exports.prixExec = prixExec;
const sleep = (ms) => {
    return new Promise(resolve => setTimeout(resolve, ms));
};
exports.sleep = sleep;
/**
 * Safely quotes a string for use in a shell command.
 */
const quote = (s) => {
    if (process.platform === 'win32') {
        // Windows PowerShell/CMD quoting
        return `"${s.replace(/"/g, '""')}"`;
    }
    // POSIX shell quoting
    return `'${s.replace(/'/g, "'\\''")}'`;
};
exports.quote = quote;
//# sourceMappingURL=utils.js.map