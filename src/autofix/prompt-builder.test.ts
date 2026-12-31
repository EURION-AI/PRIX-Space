import {describe, expect, test} from '@jest/globals'
import {buildAutofixPrompt} from './prompt-builder'
import type {ExtractedContext} from './context-extractor'

const baseContext: ExtractedContext = {
  filename: 'src/services/partial-refund.js',
  language: 'javascript',
  imports: ["const db = require('../db')"],
  targetLines: "return `SELECT * FROM audits WHERE id = '${id}'`",
  surroundingContext: "function buildAuditQuery(id) {\n  return `SELECT * FROM audits WHERE id = '${id}'`\n}",
  containingFunction: {
    name: 'buildAuditQuery',
    startLine: 10,
    endLine: 14,
    code: "function buildAuditQuery(id) {\n  return `SELECT * FROM audits WHERE id = '${id}'`\n}"
  }
}

describe('autofix prompt-builder', () => {
  test('security prompt instructs parameterized queries over naive quote escaping', () => {
    const prompt = buildAutofixPrompt(baseContext, {
      title: 'SQL Injection in buildAuditQuery',
      description: 'User input interpolated directly into SQL string.\n**Confidence: 0.95**\n<details>noise</details>',
      severity: 'critical',
      category: 'security',
      lineStart: 12,
      lineEnd: 12
    })

    expect(prompt.expectedFormat).toBe('search_replace')
    expect(prompt.userPrompt).toMatch(/parameterized queries/i)
    expect(prompt.userPrompt).toMatch(/\.replace\(\/'\/g, "''"\)/i)
    expect(prompt.userPrompt).toContain('// SECURITY:')
    expect(prompt.userPrompt).toContain('crypto.timingSafeEqual')
    expect(prompt.userPrompt).not.toContain('**Confidence:')
    expect(prompt.userPrompt).not.toContain('<details>')
  })

  test('logic prompt emphasizes guards, polarity, and rounding', () => {
    const prompt = buildAutofixPrompt(baseContext, {
      title: 'Inverted expiry comparison',
      description: 'Check uses > instead of < and lacks rounding.',
      severity: 'major',
      category: 'logic',
      lineStart: 12,
      lineEnd: 12
    })

    expect(prompt.userPrompt).toMatch(/comparison\/expiry polarity/i)
    expect(prompt.userPrompt).toMatch(/null\/undefined\/NaN\/negative/i)
    expect(prompt.userPrompt).toMatch(/rounding/i)
  })
})
