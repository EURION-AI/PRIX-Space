import {FileSummary, TOKEN_BUDGET} from './types'

let sharedTsMorphProject: any = null

async function getSharedTsMorphProject() {
  if (!sharedTsMorphProject) {
    const tsMorph = await import('ts-morph')
    sharedTsMorphProject = new tsMorph.Project({
      useInMemoryFileSystem: true
    })
  }
  return sharedTsMorphProject
}

/**
 * Generate semantic summary of a file using AST analysis with ts-morph.
 * Extracts JSX tags, React hooks, exports, fetch calls, route handlers, state usage, and context usage.
 */
export const generateFileSummary = async (
  content: string,
  path: string
): Promise<FileSummary> => {
  const lines = content.split('\n')
  const symbols: string[] = []
  const dependencies: string[] = []
  const uiElements: string[] = []
  const dataFlow: string[] = []
  const reactHooks: string[] = []
  const apiCalls: string[] = []
  const contextUsage: string[] = []

  try {
    if (
      path.endsWith('.ts') ||
      path.endsWith('.tsx') ||
      path.endsWith('.js') ||
      path.endsWith('.jsx')
    ) {
      const tsMorph = await import('ts-morph')
      const {SyntaxKind} = tsMorph
      const project = await getSharedTsMorphProject()

      const sourceFile = project.createSourceFile(path, content, {
        overwrite: true
      })

      const exportDeclarations = sourceFile.getExportDeclarations()
      for (const exportDecl of exportDeclarations) {
        const moduleSpecifier = exportDecl.getModuleSpecifierValue()
        if (moduleSpecifier) dependencies.push(moduleSpecifier)
      }

      const functions = sourceFile.getFunctions()
      const classes = sourceFile.getClasses()
      const interfaces = sourceFile.getInterfaces()

      functions.forEach((fn: any) => {
        const name = fn.getName()
        if (name) symbols.push(name)

        if (fn.isAsync()) {
          dataFlow.push(`async function: ${name}`)
        }

        fn.getDescendantsOfKind(SyntaxKind.CallExpression).forEach(
          (callExpr: any) => {
            const expr = callExpr.getExpression().getText()
            if (
              expr === 'fetch' ||
              expr.includes('axios') ||
              expr.includes('request')
            ) {
              apiCalls.push(`${name} calls ${expr}`)
            }
          }
        )
      })

      classes.forEach((cls: any) => {
        const name = cls.getName()
        if (name) symbols.push(name)

        const isReactComponent =
          cls.getExtends()?.getText().includes('Component') ||
          sourceFile.getDescendantsOfKind(SyntaxKind.JsxElement).length > 0

        if (isReactComponent) {
          dataFlow.push(`React component: ${name}`)
        }
      })

      interfaces.forEach((iface: any) => {
        const name = iface.getName()
        if (name) symbols.push(name)
      })

      sourceFile
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .forEach((callExpr: any) => {
          const expr = callExpr.getExpression().getText()
          if (
            expr.startsWith('use') &&
            expr.length > 3 &&
            expr[3] === expr[3].toUpperCase()
          ) {
            reactHooks.push(expr)
          }
        })

      if (path.endsWith('.tsx') || path.endsWith('.jsx')) {
        const jsxElements = sourceFile.getDescendantsOfKind(
          SyntaxKind.JsxSelfClosingElement
        )
        const jsxOpeningElements = sourceFile.getDescendantsOfKind(
          SyntaxKind.JsxOpeningElement
        )

        const allJsxElements = [...jsxElements, ...jsxOpeningElements]
        const uniqueTags = new Set<string>()

        allJsxElements.forEach((jsx: any) => {
          const tagName = jsx.getTagNameNode().getText()
          if (
            tagName[0] === tagName[0].toUpperCase() ||
            [
              'Button',
              'Input',
              'Form',
              'Modal',
              'Card',
              'Nav',
              'Header',
              'Footer',
              'Sidebar'
            ].includes(tagName)
          ) {
            uniqueTags.add(tagName)
          }
        })

        uiElements.push(...Array.from(uniqueTags))
      }

      sourceFile
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .forEach((callExpr: any) => {
          const expr = callExpr.getExpression().getText()
          if (
            expr.includes('Context') ||
            expr.includes('createContext') ||
            expr.includes('useContext')
          ) {
            contextUsage.push(expr)
          }
        })

      sourceFile.getVariableStatements().forEach((varStmt: any) => {
        varStmt.getDeclarations().forEach((decl: any) => {
          const name = decl.getName()
          const type = decl.getTypeNode()?.getText()
          if (type?.includes('useState') || type?.includes('useReducer')) {
            dataFlow.push(`state: ${name}`)
          }
        })
      })

      try {
        project.removeSourceFile(sourceFile)
      } catch {}
    }
  } catch (error) {
    console.log('[SUMMARY] ts-morph failed, using fallback for:', path, error)

    for (const line of lines) {
      const exportMatch = line.match(
        /export\s+(?:const|function|class|interface)\s+(\w+)/
      )
      if (exportMatch) symbols.push(exportMatch[1])

      const componentMatch = line.match(
        /function\s+(\w+)\s*\(|const\s+(\w+)\s*=/
      )
      if (componentMatch) {
        const name = componentMatch[1] || componentMatch[2]
        if (name && name[0] === name[0].toUpperCase()) symbols.push(name)
      }

      const hookMatch = line.match(/(use\w+)\(/)
      if (hookMatch) reactHooks.push(hookMatch[1])

      if (
        line.includes('fetch(') ||
        line.includes('axios.') ||
        line.includes('request(')
      ) {
        apiCalls.push('API call detected')
      }
    }
  }

  let semanticRole = 'module'
  const filename = path.split('/').pop() || path
  const lowerPath = path.toLowerCase()

  if (lowerPath.includes('/components/') || lowerPath.includes('/component/')) {
    semanticRole = 'ui-component'
  } else if (lowerPath.includes('/pages/') || lowerPath.includes('/page/')) {
    semanticRole = 'page'
  } else if (lowerPath.includes('/hooks/') || filename.includes('use')) {
    semanticRole = 'react-hook'
  } else if (lowerPath.includes('/api/') || lowerPath.includes('/routes/')) {
    semanticRole = 'api-handler'
  } else if (lowerPath.includes('/utils/') || lowerPath.includes('/helpers/')) {
    semanticRole = 'utility'
  } else if (lowerPath.includes('/services/') || lowerPath.includes('/lib/')) {
    semanticRole = 'service'
  } else if (filename.includes('api') || filename.includes('route')) {
    semanticRole = 'api-handler'
  } else if (reactHooks.length > 0) {
    semanticRole = 'react-hook'
  } else if (uiElements.length > 0) {
    semanticRole = 'ui-component'
  }

  const summaryParts: string[] = []

  if (semanticRole !== 'module') {
    summaryParts.push(`${semanticRole.replace('-', ' ')}`)
  }
  if (symbols.length > 0) {
    summaryParts.push(`exports: ${symbols.slice(0, 5).join(', ')}`)
  }
  if (reactHooks.length > 0) {
    summaryParts.push(`hooks: ${reactHooks.slice(0, 3).join(', ')}`)
  }
  if (uiElements.length > 0) {
    summaryParts.push(`UI: ${uiElements.slice(0, 3).join(', ')}`)
  }
  if (apiCalls.length > 0) {
    summaryParts.push('API calls')
  }
  if (contextUsage.length > 0) {
    summaryParts.push('context usage')
  }
  if (dataFlow.length > 0) {
    summaryParts.push('manages state/data')
  }

  const summary =
    summaryParts.length > 0
      ? summaryParts.join(' | ')
      : `File (${lines.length} lines)`

  return {
    path,
    summary: summary.substring(0, TOKEN_BUDGET.MAX_SUMMARY_CHARS),
    symbols: symbols.slice(0, TOKEN_BUDGET.MAX_SYMBOLS_PER_FILE),
    estimatedLines: lines.length,
    semanticRole,
    dependencies: dependencies.slice(0, 10),
    uiElements: uiElements.slice(0, 10),
    dataFlow: dataFlow.slice(0, 5)
  }
}
