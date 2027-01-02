import {ts} from 'ts-morph'

export const sensitive =
  /(?:-----BEGIN [^\n]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|sk-|sbp_|AKIA)[\w-]{12,}|(?:token|password|secret|api[_-]?key)\s*[:=]\s*["'][^"']{8,})/i

const UNIVERSAL_UNSAFE_RE =
  /\x60{3}|\0|\b(?:it|describe|test)\.(?:only|skip|todo)|pytest\.mark\.(?:skip|xfail)|\b(?:eval|execSync|child_process|subprocess|os\.system|fetch|requests\.|process\.env|os\.environ|writeFile|unlink|rmtree)\b|(?:jest|vi)\.mock\(|\b(?:xit|xdescribe)\b|#\[ignore\]|@Disabled\b|@Ignore\b|t\.Skip(?:f|Now)?\s*\(/

const JS_ASSERT_METHODS = [
  'strictEqual',
  'notStrictEqual',
  'deepStrictEqual',
  'notDeepStrictEqual',
  'equal',
  'notEqual',
  'deepEqual',
  'notDeepEqual',
  'ok',
  'match',
  'doesNotMatch',
  'throws',
  'rejects',
  'doesNotThrow',
  'doesNotReject',
  'fail'
]

function isTrivialExpr(expr: ts.Expression, source: ts.SourceFile): boolean {
  return (
    ts.isLiteralExpression(expr) ||
    ['true', 'false', 'null', 'undefined'].includes(expr.getText(source))
  )
}

function validateJsTsProposal(code: string, framework: string): boolean {
  const source = ts.createSourceFile(
    'proposal.tsx',
    code,
    ts.ScriptTarget.Latest,
    true
  )
  if (
    (source as typeof source & {parseDiagnostics: unknown[]}).parseDiagnostics
      .length
  )
    return false

  const allowAssert =
    framework === 'node:test' ||
    framework === 'mocha' ||
    framework === 'bun:test' ||
    framework.startsWith('custom:')
  const allowExpect = framework !== 'node:test' || /\bexpect\s*\(/.test(code)
  const hasDestructuredAssert =
    /(?:import\s*\{[^}]+\}\s*from\s*['"](?:node:)?assert(?:\/strict)?['"]|require\s*\(\s*['"](?:node:)?assert(?:\/strict)?['"]\s*\))/.test(
      code
    )

  let tests = 0
  let checked = 0

  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ['test', 'it'].includes(node.expression.getText(source))
    ) {
      tests++
      const callback = node.arguments[1]
      if (
        !callback ||
        !(ts.isFunctionExpression(callback) || ts.isArrowFunction(callback))
      )
        return

      const assertion = (n: ts.Node): boolean => {
        if (allowExpect && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const methodName = n.expression.name.text
          if (/^to[A-Z]/.test(methodName) || ['equal', 'eql', 'deep', 'include', 'throw', 'be', 'match'].includes(methodName)) {
            let receiver = n.expression.expression
            while (ts.isPropertyAccessExpression(receiver))
              receiver = receiver.expression
            if (
              ts.isCallExpression(receiver) &&
              receiver.expression.getText(source) === 'expect'
            ) {
              const value = receiver.arguments[0]
              if (
                value &&
                !isTrivialExpr(value, source) &&
                value.getText(source) !== n.arguments[0]?.getText(source)
              )
                return true
            }
          }
        }
        if (
          allowAssert &&
          hasDestructuredAssert &&
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          JS_ASSERT_METHODS.includes(n.expression.text)
        ) {
          const firstArg = n.arguments[0]
          const secondArg = n.arguments[1]
          if (
            firstArg &&
            !isTrivialExpr(firstArg, source) &&
            (!secondArg ||
              firstArg.getText(source) !== secondArg.getText(source))
          )
            return true
        }
        if (
          allowAssert &&
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ['assert', 'chai'].includes(n.expression.expression.getText(source)) &&
          JS_ASSERT_METHODS.includes(n.expression.name.text)
        ) {
          const firstArg = n.arguments[0]
          const secondArg = n.arguments[1]
          if (
            firstArg &&
            !isTrivialExpr(firstArg, source) &&
            (!secondArg ||
              firstArg.getText(source) !== secondArg.getText(source))
          )
            return true
        }
        return ts.forEachChild(n, assertionBranch) === true
      }

      function assertionBranch(child: ts.Node) {
        return assertion(child) || undefined
      }

      if (assertion(callback.body)) checked++
    }
    ts.forEachChild(node, visit)
  }

  visit(source)
  return tests > 0 && checked === tests
}

function balancedDelims(code: string): boolean {
  let brace = 0
  let paren = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let escaped = false
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && (inSingle || inDouble)) {
      escaped = true
      continue
    }
    if (!inDouble && !inBacktick && ch === '\'') inSingle = !inSingle
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '{') brace++
      else if (ch === '}') brace--
      else if (ch === '(') paren++
      else if (ch === ')') paren--
      if (brace < 0 || paren < 0) return false
    }
  }
  return brace === 0 && paren === 0
}

function validatePythonProposal(code: string, framework: string): boolean {
  const clean = code.replace(/^\s*#.*$/gm, '')
  if (framework === 'unittest') {
    const hasTestMethod = /\bdef test_\w+\s*\(\s*self\b/.test(clean)
    const hasAssertion =
      /\bself\.assert(?:Equal|NotEqual|True|False|Is|IsNot|IsNone|IsNotNone|In|NotIn|Raises|AlmostEqual|Greater|Less|Regex)\s*\(/.test(
        clean
      )
    const trivial =
      /\bself\.assert(?:True|False)\s*\(\s*(?:True|False|1|0)\s*\)/m.test(clean)
    return hasTestMethod && hasAssertion && !trivial
  }
  return (
    /\bdef test_\w+\s*\(/.test(clean) &&
    /\b(?:assert\s+(?!(?:True|1)\s*$)\w+|pytest\.raises\()/.test(clean) &&
    !/\bassert\s+(?:True|1)\s*$/m.test(clean)
  )
}

function validateGoProposal(code: string): boolean {
  const clean = code.replace(/^\s*\/\/.*$/gm, '')
  if (/\b(?:exec\.Command|os\.RemoveAll|os\.WriteFile|http\.Get|http\.Post)\b/.test(clean))
    return false
  return (
    balancedDelims(clean) &&
    /\bfunc\s+(?:Test|Benchmark|Example)[A-Z]\w*\s*\(/.test(clean) &&
    /\b(?:t\.(?:Fatal|Fatalf|Error|Errorf|Fail|FailNow)|assert\.\w+|require\.\w+)\s*\(/.test(
      clean
    )
  )
}

function validateRustProposal(code: string): boolean {
  const clean = code.replace(/^\s*\/\/.*$/gm, '')
  if (/\b(?:std::process::Command|std::fs::remove_|std::fs::write)\b/.test(clean))
    return false
  return (
    balancedDelims(clean) &&
    /#\[(?:[\w:]+::)?test\]/.test(clean) &&
    /\bfn\s+\w+\s*\(/.test(clean) &&
    /\b(?:assert!|assert_eq!|assert_ne!|matches!|should_panic)/.test(clean) &&
    !/\bassert!\(\s*true\s*\)/.test(clean)
  )
}

function validateJunitProposal(code: string): boolean {
  const clean = code.replace(/^\s*\/\/.*$/gm, '')
  if (/\b(?:Runtime\.getRuntime|ProcessBuilder|Files\.delete)\b/.test(clean))
    return false
  return (
    balancedDelims(clean) &&
    /@Test\b/.test(clean) &&
    /\b(?:assert(?:Equals|NotEquals|True|False|Null|NotNull|Throws|That|Same|ArrayEquals)|verify)\s*\(/.test(
      clean
    ) &&
    !/\bassertTrue\s*\(\s*true\s*\)/.test(clean)
  )
}

function validateDotnetProposal(code: string): boolean {
  const clean = code.replace(/^\s*\/\/.*$/gm, '')
  if (/\b(?:Process\.Start|File\.Delete|Directory\.Delete)\b/.test(clean))
    return false
  return (
    balancedDelims(clean) &&
    /\[(?:Fact|Theory|Test|TestMethod)\]/.test(clean) &&
    /\bAssert\.\w+\s*\(/.test(clean) &&
    !/\bAssert\.True\s*\(\s*true\s*\)/.test(clean)
  )
}

function validateRubyProposal(code: string, framework: string): boolean {
  const clean = code.replace(/^\s*#.*$/gm, '')
  if (/\b(?:system|FileUtils\.rm_rf|Net::HTTP)\b/.test(clean)) return false
  if (framework === 'rspec') {
    return /\bit\s+['"]/.test(clean) && /\bexpect\s*\(/.test(clean) && /\.to\b/.test(clean)
  }
  return /\bdef test_\w+/.test(clean) && /\bassert(?:_equal|_raises|_match|_nil|_includes)?\b/.test(clean)
}

function validatePhpProposal(code: string): boolean {
  const clean = code.replace(/^\s*\/\/.*$/gm, '')
  if (/\b(?:shell_exec|passthru|unlink|exec)\s*\(/.test(clean)) return false
  return (
    balancedDelims(clean) &&
    /\bfunction\s+test\w*\s*\(/.test(clean) &&
    /\$this->(?:assert\w+|expectException)\s*\(/.test(clean)
  )
}

function validateUniversalProposal(code: string, framework: string): boolean {
  if (/custom:(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(framework)) {
    return validateJsTsProposal(code, framework)
  }
  if (/custom:py/.test(framework)) {
    return validatePythonProposal(code, 'pytest')
  }
  const clean = code.replace(/^\s*(?:\/\/|#|--).*$/gm, '')
  if (!balancedDelims(clean)) return false
  const hasTestDecl =
    /\b(?:def\s+test_\w+|func\s+Test[A-Z]\w*|function\s+test\w*|fn\s+test_\w+|(?:it|test)\s*\(|@Test\b|#\[test\]|\[(?:Fact|Theory|Test|TestMethod)\])/i.test(
      clean
    )
  const hasAssertion =
    /\b(?:assert\w*|expect|require\.\w+|t\.(?:Error|Fatal)|should|CHECK\(|EXPECT_|TEST_CASE)\b/i.test(
      clean
    )
  return hasTestDecl && hasAssertion
}

export function validProposal(code: string, framework: string): boolean {
  if (sensitive.test(code)) return false
  // Strip single-line comments before unsafe-token checks so explanatory comments
  // mentioning e.g. "does not call fetch" do not falsely reject clean test drafts.
  const commentFree = code
    .replace(/^\s*(?:\/\/|#).*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  if (UNIVERSAL_UNSAFE_RE.test(commentFree)) return false

  switch (framework) {
    case 'pytest':
    case 'unittest':
      return validatePythonProposal(code, framework)
    case 'go:test':
      return validateGoProposal(code)
    case 'cargo:test':
      return validateRustProposal(code)
    case 'junit':
      return validateJunitProposal(code)
    case 'xunit':
    case 'nunit':
    case 'mstest':
    case 'dotnet:test':
      return validateDotnetProposal(code)
    case 'rspec':
    case 'minitest':
      return validateRubyProposal(code, framework)
    case 'phpunit':
      return validatePhpProposal(code)
    case 'jest':
    case 'vitest':
    case 'node:test':
    case 'mocha':
    case 'bun:test':
      return validateJsTsProposal(code, framework)
    default:
      if (framework.startsWith('custom:')) {
        return validateUniversalProposal(code, framework)
      }
      return validateJsTsProposal(code, framework)
  }
}
