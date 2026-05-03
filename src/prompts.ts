import {Inputs} from './inputs'
import * as fs from 'fs'
import * as path from 'path'

/**
 * OPTIMIZED PROMPTS: Concise, direct, minimal token usage
 * Templates are now loaded from the 'prompts/' directory for better maintainability.
 */
export class Prompts {
  summarize: string
  summarizeReleaseNotes: string

  // DEPRECATED: No longer used - summarization pipeline removed
  summarizeFileDiff = ``
  triageFileDiff = ``
  summarizeChangesets = ``
  summarizePrefix = ``
  summarizeShort = ``

  // Prompt templates loaded from files with hardcoded fallbacks
  reviewFileDiff: string
  comment: string
  fixSuggestion: string
  globalSummary: string

  constructor(summarize = '', summarizeReleaseNotes = '') {
    this.summarize = summarize
    this.summarizeReleaseNotes = summarizeReleaseNotes

    // Load templates from prompts/ directory
    this.reviewFileDiff = this.loadPrompt('review-file-diff.md', `Review this code change. Be strict and concise.
... (fallback content shortened for brevity) ...
`)

    this.comment = this.loadPrompt('comment.md', `Reply to this instruction in the context of the PR.
...
`)

    this.fixSuggestion = this.loadPrompt('fix-suggestion.md', `The code suggestion for \`$filename\` failed CI:
...
`)

    this.globalSummary = this.loadPrompt('global-summary.md', `Summarize the changes in this Pull Request based on the provided file summaries. 

Format:
1. Overview
2. File Changes
3. Key Features
`)
  }

  private loadPrompt(filename: string, fallback: string): string {
    try {
      const promptPath = path.join(process.cwd(), 'prompts', filename)
      if (fs.existsSync(promptPath)) {
        return fs.readFileSync(promptPath, 'utf8')
      }
    } catch (e) {
      console.error(`Failed to load prompt ${filename}: ${e}`)
    }
    return fallback
  }

  renderSummarizeFileDiff(inputs: Inputs, reviewSimpleChanges: boolean): string {
    let prompt = this.summarizeFileDiff
    if (reviewSimpleChanges === false) {
      prompt += this.triageFileDiff
    }
    return inputs.render(prompt)
  }

  renderSummarizeChangesets(inputs: Inputs): string {
    return inputs.render(this.summarizeChangesets)
  }

  renderSummarize(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarize
    return inputs.render(prompt)
  }

  renderSummarizeShort(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarizeShort
    return inputs.render(prompt)
  }

  renderSummarizeReleaseNotes(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarizeReleaseNotes
    return inputs.render(prompt)
  }

  renderComment(inputs: Inputs): string {
    return inputs.render(this.comment)
  }

  renderReviewFileDiff(inputs: Inputs): string {
    return inputs.render(this.reviewFileDiff)
  }

  renderGlobalSummary(inputs: Inputs): string {
    return inputs.render(this.globalSummary)
  }

  renderFixSuggestion(inputs: Inputs, suggestion: string, error: string): string {
    const ins = inputs.clone()
    ins.suggestion = suggestion
    ins.error = error
    return ins.render(this.fixSuggestion)
  }
}
