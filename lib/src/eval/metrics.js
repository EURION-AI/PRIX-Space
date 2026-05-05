"use strict";
/**
 * PRIX AI Evaluation System - Metrics Aggregation
 * Tracks and aggregates test metrics over time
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
exports.MetricsAggregator = void 0;
const fs = __importStar(require("fs"));
class MetricsAggregator {
    baselinePath;
    historyPath;
    constructor(options) {
        this.baselinePath = options.baselinePath;
        this.historyPath = options.historyPath || null;
    }
    /**
     * Aggregate metrics from test results
     */
    aggregate(results) {
        const totalTests = results.length;
        const passedTests = results.filter(r => r.passed).length;
        const failedTests = totalTests - passedTests;
        // Calculate accuracy
        const accuracy = totalTests > 0 ? passedTests / totalTests : 0;
        // Calculate false positives and negatives
        const falsePositives = results.filter(r => !r.expected.shouldDetectIssue && r.output.detectedIssues).length;
        const falseNegatives = results.filter(r => r.expected.shouldDetectIssue && !r.output.detectedIssues).length;
        // Auto-PR metrics
        const autoPRTests = results.filter(r => r.expected.shouldAutoPR);
        const autoPRCorrect = autoPRTests.filter(r => r.expected.shouldAutoPR === r.output.autoPRTriggered).length;
        const autoPRPrecision = autoPRTests.length > 0 ? autoPRCorrect / autoPRTests.length : 0;
        // Calculate recall for auto-PR (of all that should have auto-PR, how many did)
        const autoPRTriggered = results.filter(r => r.output.autoPRTriggered);
        const autoPRCorrectRecall = autoPRTriggered.filter(r => r.expected.shouldAutoPR === r.output.autoPRTriggered).length;
        const autoPRRecall = autoPRTriggered.length > 0
            ? autoPRCorrectRecall / autoPRTriggered.length
            : 0;
        // Calculate average execution time
        const avgExecutionTime = results.length > 0
            ? results.reduce((sum, r) => sum + r.executionTime, 0) / results.length
            : 0;
        // Aggregate by category
        const byCategory = {};
        const categories = [...new Set(results.map(r => r.category))];
        for (const category of categories) {
            const categoryResults = results.filter(r => r.category === category);
            const catTotal = categoryResults.length;
            const catPassed = categoryResults.filter(r => r.passed).length;
            byCategory[category] = {
                total: catTotal,
                passed: catPassed,
                failed: catTotal - catPassed,
                accuracy: catTotal > 0 ? catPassed / catTotal : 0
            };
        }
        return {
            totalTests,
            passedTests,
            failedTests,
            accuracy,
            falsePositives,
            falseNegatives,
            autoPRPrecision,
            autoPRRecall,
            avgExecutionTime,
            byCategory
        };
    }
    /**
     * Save current results as new baseline
     */
    saveBaseline(results, version = '1.0.0') {
        const baseline = {
            timestamp: new Date().toISOString(),
            version,
            summary: this.aggregate(results),
            results
        };
        fs.writeFileSync(this.baselinePath, JSON.stringify(baseline, null, 2));
        console.log(`✅ Baseline saved to ${this.baselinePath}`);
    }
    /**
     * Load existing baseline
     */
    loadBaseline() {
        if (!fs.existsSync(this.baselinePath)) {
            return null;
        }
        try {
            const data = fs.readFileSync(this.baselinePath, 'utf8');
            return JSON.parse(data);
        }
        catch (e) {
            console.error(`Failed to load baseline: ${e}`);
            return null;
        }
    }
    /**
     * Detect regressions by comparing current results with baseline
     */
    detectRegression(currentResults) {
        const baseline = this.loadBaseline();
        if (!baseline) {
            return {
                hasRegression: false,
                accuracyDelta: 0,
                newFailures: [],
                fixedTests: [],
                details: ['No baseline found - cannot detect regression']
            };
        }
        const currentSummary = this.aggregate(currentResults);
        const baselineSummary = baseline.summary;
        // Calculate accuracy delta
        const accuracyDelta = currentSummary.accuracy - baselineSummary.accuracy;
        // Find new failures
        const newFailures = [];
        const fixedTests = [];
        for (const current of currentResults) {
            const baselineResult = baseline.results.find(r => r.testName === current.testName);
            if (baselineResult) {
                if (baselineResult.passed && !current.passed) {
                    newFailures.push(current.testName);
                }
                else if (!baselineResult.passed && current.passed) {
                    fixedTests.push(current.testName);
                }
            }
        }
        // Determine if regression occurred
        const hasRegression = accuracyDelta < -0.05 || newFailures.length > 0;
        const details = [];
        if (accuracyDelta < 0) {
            details.push(`Accuracy decreased by ${(Math.abs(accuracyDelta) * 100).toFixed(1)}%`);
        }
        else if (accuracyDelta > 0) {
            details.push(`Accuracy increased by ${(accuracyDelta * 100).toFixed(1)}%`);
        }
        if (newFailures.length > 0) {
            details.push(`${newFailures.length} test(s) started failing`);
        }
        if (fixedTests.length > 0) {
            details.push(`${fixedTests.length} test(s) now passing`);
        }
        return {
            hasRegression,
            accuracyDelta,
            newFailures,
            fixedTests,
            details
        };
    }
    /**
     * Append current run to history
     */
    appendHistory(results, version) {
        if (!this.historyPath)
            return;
        let history = [];
        if (fs.existsSync(this.historyPath)) {
            try {
                history = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
            }
            catch (e) {
                console.warn(`Failed to load history: ${e}`);
            }
        }
        const entry = {
            timestamp: new Date().toISOString(),
            version: version || 'unknown',
            summary: this.aggregate(results),
            results
        };
        history.push(entry);
        // Keep only last 50 entries
        if (history.length > 50) {
            history = history.slice(-50);
        }
        fs.writeFileSync(this.historyPath, JSON.stringify(history, null, 2));
    }
    /**
     * Generate comprehensive metrics report
     */
    generateReport(summary, regression) {
        const lines = [
            '\n' + '='.repeat(70),
            'PRIX AI Evaluation Metrics Report',
            '='.repeat(70),
            '',
            '--- Overall Metrics ---',
            `  Total Tests:    ${summary.totalTests}`,
            `  Passed:         ${summary.passedTests} (${(summary.accuracy * 100).toFixed(1)}%)`,
            `  Failed:         ${summary.failedTests}`,
            '',
            '--- Quality Metrics ---',
            `  False Positives:  ${summary.falsePositives}`,
            `  False Negatives:  ${summary.falseNegatives}`,
            `  Auto-PR Precision: ${(summary.autoPRPrecision * 100).toFixed(1)}%`,
            '',
            '--- Performance ---',
            `  Avg Execution Time: ${summary.avgExecutionTime.toFixed(0)}ms per test`,
            '',
            '--- By Category ---'
        ];
        for (const [category, metrics] of Object.entries(summary.byCategory)) {
            lines.push(`  ${category}:`);
            lines.push(`    Total: ${metrics.total}, Passed: ${metrics.passed}, Failed: ${metrics.failed}`);
            lines.push(`    Accuracy: ${(metrics.accuracy * 100).toFixed(1)}%`);
        }
        if (regression) {
            lines.push('');
            lines.push('--- Regression Analysis ---');
            lines.push(`  Status: ${regression.hasRegression
                ? '❌ REGRESSION DETECTED'
                : '✅ No Regression'}`);
            if (regression.accuracyDelta !== 0) {
                const deltaStr = regression.accuracyDelta > 0
                    ? `+${(regression.accuracyDelta * 100).toFixed(1)}%`
                    : `${(regression.accuracyDelta * 100).toFixed(1)}%`;
                lines.push(`  Accuracy Delta: ${deltaStr}`);
            }
            if (regression.newFailures.length > 0) {
                lines.push(`  New Failures: ${regression.newFailures.join(', ')}`);
            }
            if (regression.fixedTests.length > 0) {
                lines.push(`  Fixed Tests: ${regression.fixedTests.join(', ')}`);
            }
            if (regression.details.length > 0) {
                lines.push('  Details:');
                for (const detail of regression.details) {
                    lines.push(`    - ${detail}`);
                }
            }
        }
        lines.push('');
        lines.push('='.repeat(70));
        return lines.join('\n');
    }
    /**
     * Export metrics in various formats
     */
    exportMetrics(summary, format) {
        switch (format) {
            case 'json':
                return JSON.stringify(summary, null, 2);
            case 'csv':
                return this.toCSV(summary);
            case 'markdown':
                return this.toMarkdown(summary);
            default:
                throw new Error(`Unsupported format: ${format}`);
        }
    }
    toCSV(summary) {
        const lines = [
            'Metric,Value',
            `Total Tests,${summary.totalTests}`,
            `Passed,${summary.passedTests}`,
            `Failed,${summary.failedTests}`,
            `Accuracy,${summary.accuracy}`,
            `False Positives,${summary.falsePositives}`,
            `False Negatives,${summary.falseNegatives}`,
            `Auto-PR Precision,${summary.autoPRPrecision}`,
            `Avg Execution Time,${summary.avgExecutionTime}`
        ];
        lines.push('\nCategory,Total,Passed,Failed,Accuracy');
        for (const [category, metrics] of Object.entries(summary.byCategory)) {
            lines.push(`${category},${metrics.total},${metrics.passed},${metrics.failed},${metrics.accuracy}`);
        }
        return lines.join('\n');
    }
    toMarkdown(summary) {
        const lines = [
            '# PRIX AI Evaluation Metrics',
            '',
            '## Overall Metrics',
            '',
            '| Metric | Value |',
            '|--------|-------|',
            `| Total Tests | ${summary.totalTests} |`,
            `| Passed | ${summary.passedTests} (${(summary.accuracy * 100).toFixed(1)}%) |`,
            `| Failed | ${summary.failedTests} |`,
            `| False Positives | ${summary.falsePositives} |`,
            `| False Negatives | ${summary.falseNegatives} |`,
            `| Auto-PR Precision | ${(summary.autoPRPrecision * 100).toFixed(1)}% |`,
            `| Avg Execution Time | ${summary.avgExecutionTime.toFixed(0)}ms |`,
            '',
            '## By Category',
            '',
            '| Category | Total | Passed | Failed | Accuracy |',
            '|----------|-------|--------|--------|----------|'
        ];
        for (const [category, metrics] of Object.entries(summary.byCategory)) {
            lines.push(`| ${category} | ${metrics.total} | ${metrics.passed} | ${metrics.failed} | ${(metrics.accuracy * 100).toFixed(1)}% |`);
        }
        return lines.join('\n');
    }
}
exports.MetricsAggregator = MetricsAggregator;
//# sourceMappingURL=metrics.js.map