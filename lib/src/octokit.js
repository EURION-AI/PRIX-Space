"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.octokit = void 0;
exports.setOctokit = setOctokit;
const context_1 = require("./context");
/**
 * Access the Octokit instance for the current request context.
 * Thread-safe for Probot.
 */
exports.octokit = new Proxy({}, {
    get(target, prop) {
        const context = context_1.als.getStore();
        if (!context) {
            throw new Error('Octokit accessed outside of an isolated context.');
        }
        return context.octokit[prop];
    }
});
// No-op kept for backward compatibility - ALS proxy is the only pattern used
function setOctokit(_newOctokit) { }
//# sourceMappingURL=octokit.js.map