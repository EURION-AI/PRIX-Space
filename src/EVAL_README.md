# PRIX AI Evaluation System

Complete testing and evaluation framework for the PRIX AI PR reviewer.

## Overview

This system enables:

- **Local PR Simulation** - Test code changes without GitHub
- **Automated Evaluation** - Validate review accuracy
- **Metrics Tracking** - Monitor performance over time
- **Regression Detection** - Catch performance degradations
- **Mock GitHub Layer** - Safe testing without external calls

## Architecture

```
src/eval/
├── types.ts         # Core type definitions
├── test-runner.ts   # Local PR simulation engine
├── evaluator.ts     # Output evaluation engine
├── metrics.ts       # Metrics aggregation & regression detection
├── mock-github.ts   # Mock GitHub API layer
├── cli.ts           # Command-line interface
└── index.ts         # Module exports
```

## Test Case Structure

```
tests/
├── bugs/
│   └── mutation_bug/
│       ├── base/           # Original code
│       │   └── utils.ts
│       ├── head/           # Changed code
│       │   └── utils.ts
│       └── expected.json   # Expected results
└── security/
    └── sql_injection/
        ├── base/
        ├── head/
        └── expected.json
```

### expected.json Format

```json
{
  "shouldDetectIssue": true,
  "issueType": "mutation",
  "expectedConfidence": "high",
  "shouldAutoPR": false,
  "maxChangedLines": 5,
  "shouldComment": true
}
```

## CLI Commands

### Run All Tests

```bash
npm run test:eval
```

### Run Single Test

```bash
npm run test:single -- --test tests/bugs/mutation_bug
```

### Compare with Baseline

```bash
npm run test:compare
```

### Save New Baseline

```bash
npm run test:baseline
```

### Generate Report

```bash
npm run test:report
# Or with specific format:
npm run test:report -- --format json
npm run test:report -- --format markdown
npm run test:report -- --format csv
```

### Fail on Regression

```bash
npm run test:eval -- --fail-on-regression
```

## Scoring System

Each test is scored on:

- **Detection** - Was the issue correctly detected?
- **Classification** - Was the issue type correct?
- **Confidence** - Did confidence match expectation?
- **Auto-PR** - Was auto-PR decision correct?

## Metrics Tracked

- Total tests, passed, failed
- Accuracy percentage
- False positives & negatives
- Auto-PR precision & recall
- Average execution time
- Metrics by category

## Output Files

```
eval-output/
├── baseline_metrics.json    # Saved baseline
├── last_results.json        # Last run results
├── metrics_history.json     # Historical data
├── test1.log                # Individual test logs
└── ...
```

## Regression Detection

The system automatically:

1. Compares current results with baseline
2. Detects accuracy degradation
3. Identifies new test failures
4. Flags improvements (fixed tests)
5. Fails CI if `--fail-on-regression` is set

## API Usage

```typescript
import {TestRunner, Evaluator, MetricsAggregator} from './src/eval'

// Run a test
const runner = new TestRunner({testsDir: './tests', outputDir: './output'})
const testCases = runner.loadTestCases()
const output = await runner.runTestCase(testCases[0])

// Evaluate
const evaluator = new Evaluator()
const result = evaluator.evaluate(testCases[0], output)

// Aggregate metrics
const metrics = new MetricsAggregator({baselinePath: './baseline.json'})
const summary = metrics.aggregate([result])
const regression = metrics.detectRegression([result])
```

## Constraints

- Does NOT modify core review logic
- Integrates with existing pipeline
- Runs fast (<2s per test without AI)
- Deterministic (mocked GitHub)
- Safe for CI/CD
