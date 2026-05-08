/**
 * SIMPLE VARIABLE INTERPOLATION
 *
 * Lightweight template variable replacement.
 * No cloning. No mutation. No sanitization complexity.
 * Simple string replacement only.
 */

export class Inputs {
  filename?: string
  fileContent?: string
  patches?: string
  staticAnalysis?: string
  issues?: string

  constructor(
    filename?: string,
    fileContent?: string,
    patches?: string,
    staticAnalysis?: string,
    issues?: string
  ) {
    this.filename = filename
    this.fileContent = fileContent
    this.patches = patches
    this.staticAnalysis = staticAnalysis
    this.issues = issues
  }

  render(template: string): string {
    if (!template) return ''

    let result = template
    if (this.filename) {
      result = result.replace(/\$filename/g, this.filename)
    }
    if (this.fileContent) {
      result = result.replace(/\$file_content/g, this.fileContent)
    }
    if (this.patches) {
      result = result.replace(/\$patches/g, this.patches)
    }
    if (this.staticAnalysis) {
      result = result.replace(/\$static_analysis/g, this.staticAnalysis)
    }
    if (this.issues) {
      result = result.replace(/\$issues/g, this.issues)
    }
    return result
  }
}
