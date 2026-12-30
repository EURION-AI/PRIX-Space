import {ts} from 'ts-morph'
export const sensitive =
  /(?:-----BEGIN [^\n]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|sk-|sbp_|AKIA)[\w-]{12,}|(?:token|password|secret|api[_-]?key)\s*[:=]\s*["'][^"']{8,})/i
export function validProposal(code: string, framework: string) {
  if (
    sensitive.test(code) ||
    /\x60{3}|\0|\b(?:it|describe|test)\.(?:only|skip|todo)|pytest\.mark\.(?:skip|xfail)|\b(?:eval|execSync|child_process|subprocess|os\.system|fetch|requests\.|process\.env|os\.environ|writeFile|unlink|rmtree)\b|(?:jest|vi)\.mock\(|\b(?:xit|xdescribe)\b/.test(
      code
    )
  )
    return false
  const clean = code.replace(/^\s*(?:#|\/\/).*$/gm, '')
  if (framework === 'pytest')
    return (
      /\bdef test_\w+\s*\(/.test(clean) &&
      /\b(?:assert\s+(?!(?:True|1)\s*$)\w+|pytest\.raises\()/.test(clean) &&
      !/\bassert\s+(?:True|1)\s*$/m.test(clean)
    )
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
  let tests = 0,
    checked = 0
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
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          /^to[A-Z]/.test(n.expression.name.text)
        ) {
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
              !ts.isLiteralExpression(value) &&
              !['true', 'false', 'null', 'undefined'].includes(
                value.getText(source)
              ) &&
              value.getText(source) !== n.arguments[0]?.getText(source)
            )
              return true
          }
        }
        if (
          framework === 'node:test' &&
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.expression.getText(source) === 'assert' &&
          [
            'strictEqual',
            'notStrictEqual',
            'deepStrictEqual',
            'equal',
            'deepEqual',
            'ok',
            'match',
            'throws',
            'rejects'
          ].includes(n.expression.name.text)
        ) {
          const firstArg = n.arguments[0]
          const secondArg = n.arguments[1]
          if (
            firstArg &&
            !ts.isLiteralExpression(firstArg) &&
            !['true', 'false', 'null', 'undefined'].includes(
              firstArg.getText(source)
            ) &&
            (!secondArg || firstArg.getText(source) !== secondArg.getText(source))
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
