/**
 * AST VALIDATION
 *
 * Validates generated fixes and patches using AST.
 * Infrastructure only - NEVER modifies LLM output or rewrites content.
 */

import Parser from 'web-tree-sitter'

let parser: Parser | null = null

async function initParser(): Promise<Parser> {
  if (!parser) {
    await Parser.init()
    parser = new Parser()
  }
  return parser
}

export interface ASTValidationResult {
  valid: boolean
  error?: string
}

/**
 * Validate that code is syntactically valid using AST parsing.
 * Used for validating generated fixes and patches.
 * 
 * @param code - The code to validate
 * @param language - The programming language
 * @returns Validation result
 */
export async function validateSyntax(
  code: string,
  language: string = 'typescript'
): Promise<ASTValidationResult> {
  try {
    const p = await initParser()
    
    // Map language to tree-sitter language
    const languageMap: Record<string, string> = {
      typescript: 'typescript',
      javascript: 'javascript',
      tsx: 'tsx',
      jsx: 'jsx',
      python: 'python',
      go: 'go',
      rust: 'rust',
      java: 'java'
    }
    
    const tsLanguage = languageMap[language.toLowerCase()] || language
    
    // Try to parse the code
    const tree = p.parse(code)
    
    if (tree.rootNode.hasError()) {
      return {
        valid: false,
        error: 'Syntax error detected in code'
      }
    }
    
    return { valid: true }
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : 'Unknown validation error'
    }
  }
}

/**
 * Validate a patch/diff for syntax safety.
 * Ensures the patched code would be syntactically valid.
 * 
 * @param originalCode - Original code before patch
 * @param patch - The patch to apply
 * @param language - The programming language
 * @returns Validation result
 */
export async function validatePatchSyntax(
  originalCode: string,
  patch: string,
  language: string = 'typescript'
): Promise<ASTValidationResult> {
  // Simple validation: check if patch contains valid syntax patterns
  // This is a basic check - full patch application would require more complex logic
  
  try {
    // Extract added lines from patch (lines starting with +)
    const addedLines = patch
      .split('\n')
      .filter(line => line.startsWith('+') && !line.startsWith('+++'))
      .map(line => line.slice(1))
      .join('\n')
    
    if (addedLines.trim().length === 0) {
      return { valid: true } // No additions to validate
    }
    
    // Validate the added code
    return await validateSyntax(addedLines, language)
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : 'Patch validation error'
    }
  }
}
