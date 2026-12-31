import {describe, expect, test} from '@jest/globals'
import {buildAutofixPrompt} from './prompt-builder'
import {buildMultiIssuePrompt} from './index'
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

  test('injects remedy, sibling findings, and compact PR summary as non-restrictive hints', () => {
    const prompt = buildAutofixPrompt(baseContext, {
      title: 'Unchecked int() conversion',
      description: 'format_report_section_01 converts raw input without guard.',
      severity: 'major',
      category: 'reliability',
      lineStart: 12,
      lineEnd: 12,
      remedyHint: '- return int(raw)\n+ return _safe_int(raw)',
      relatedHints: [
        '[major L30] Unchecked int() in format_report_section_02',
        '[major L48] Unchecked int() in format_report_section_03'
      ],
      summaryContext: 'Issues detected: 3. Missing safe parsing across report sections.'
    })

    expect(prompt.userPrompt).toContain('SUGGESTED FIX HINT')
    expect(prompt.userPrompt).toContain('_safe_int(raw)')
    expect(prompt.userPrompt).toContain('ADDITIONAL REVIEW CONTEXT')
    expect(prompt.userPrompt).toContain('format_report_section_02')
    expect(prompt.userPrompt).toContain('PR Summary note: Issues detected: 3.')
    expect(prompt.userPrompt).toMatch(/without restricting yourself to a single line/i)
    expect(prompt.userPrompt).toMatch(/identical repeated occurrences/i)
  })

  test('caps oversized summaryContext and remedyHint to keep token usage bounded', () => {
    const prompt = buildAutofixPrompt(baseContext, {
      title: 'Bug',
      description: 'Fix bug',
      severity: 'minor',
      category: 'logic',
      lineStart: 12,
      lineEnd: 12,
      remedyHint: 'x'.repeat(1200),
      summaryContext: 'y'.repeat(2000),
      relatedHints: Array.from({length: 12}, (_, i) => `[minor L${i}] hint ${i}`)
    })

    expect(prompt.userPrompt).not.toContain('x'.repeat(401))
    expect(prompt.userPrompt).not.toContain('y'.repeat(801))
    expect(prompt.userPrompt).toContain('hint 5')
    expect(prompt.userPrompt).not.toContain('hint 6')
  })

  test('buildMultiIssuePrompt preserves remedyHint, sibling hints, and summaryContext for grouped functions', () => {
    const multi = buildMultiIssuePrompt(
      'def format_report(v):\n  return int(v)',
      'format_report',
      'src/report.py',
      'python',
      [
        {
          title: 'Unchecked int() in section 01',
          description: 'Raw int() throws on invalid input.',
          severity: 'major',
          category: 'reliability',
          lineStart: 10,
          lineEnd: 12,
          remedyHint: '- return int(v)\n+ return _safe_int(v)',
          relatedHints: ['[major L40] Same pattern in section 02'],
          summaryContext: 'Issues detected: 4 across report formatting.'
        },
        {
          title: 'Missing negative guard',
          description: 'Negative amounts accepted.',
          severity: 'major',
          category: 'logic',
          lineStart: 14,
          lineEnd: 16
        }
      ]
    )

    expect(multi).toContain('Suggested fix hint:')
    expect(multi).toContain('_safe_int(v)')
    expect(multi).toContain('ADDITIONAL REVIEW CONTEXT')
    expect(multi).toContain('Same pattern in section 02')
    expect(multi).toContain('PR Summary note: Issues detected: 4')
  })
})
