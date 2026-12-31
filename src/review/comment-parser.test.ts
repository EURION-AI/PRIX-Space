import {describe, expect, jest, test} from '@jest/globals'
import {COMMENT_TAG} from '../templates'
import {
  parseExistingReviewComments,
  parseExistingReviewContext
} from './comment-parser'

describe('review/comment-parser', () => {
  test('uses original_line fallback, paginates review comments, and builds compact summaryContext', async () => {
    const page1 = Array.from({length: 100}, (_, i) =>
      i === 0
        ? {
            path: 'src/report.py',
            line: null,
            original_line: 42,
            body: `🟠 **Unchecked int() conversion**\n\nConverts raw input without validation.\n\n**Confidence: High (90%)**\n\n${COMMENT_TAG}`
          }
        : {
            path: 'src/noise.ts',
            line: i,
            body: 'Unrelated human comment'
          }
    )
    const page2 = [
      {
        path: 'src/report.py',
        line: 88,
        original_line: 88,
        body: `🔴 **SQL Injection**\n\nUser input interpolated into query.\n\n<details>\n<summary>🛠 Suggested Fix</summary>\n\n\`\`\`diff\n- query = f"SELECT * FROM t WHERE id={id}"\n+ query = "SELECT * FROM t WHERE id=%s"\n\`\`\`\n</details>\n\n${COMMENT_TAG}`
      }
    ]

    const listReviewComments = jest
      .fn<any>()
      .mockResolvedValueOnce({data: page1})
      .mockResolvedValueOnce({data: page2})
    const listComments = jest.fn<any>().mockResolvedValueOnce({
      data: [
        {
          body: `## PR Review Summary\n\nIssues detected: 2 (critical: 1, major: 1).\n\n<details>hidden boilerplate</details>\n\n<summary>🛠 Suggested Fix</summary>\n\`\`\`diff\n- raw()\n+ safe()\n\`\`\`\n\n${COMMENT_TAG}`
        },
        {
          body: 'Plain human comment should be ignored'
        }
      ]
    })

    const octokit = {
      pulls: {listReviewComments},
      issues: {listComments}
    }

    const ctx = await parseExistingReviewContext(octokit, 'acme', 'app', 22)
    expect(listReviewComments).toHaveBeenCalledTimes(2)
    expect(ctx.suggestions).toHaveLength(2)
    expect(ctx.suggestions[0].startLine).toBe(42)
    expect(ctx.suggestions[1].startLine).toBe(88)
    expect(ctx.suggestions[1].remedy).toContain('SELECT * FROM t WHERE id=%s')

    expect(ctx.summaryContext).toContain('Issues detected: 2')
    expect(ctx.summaryContext).toContain('Suggested fix hint: - raw()')
    expect(ctx.summaryContext).not.toContain('hidden boilerplate')
    expect(ctx.summaryContext).not.toContain('Plain human comment')
    expect(ctx.summaryContext.length).toBeLessThanOrEqual(800)

    // Backwards-compatible wrapper returns suggestions array
    listReviewComments.mockResolvedValueOnce({data: page2})
    listComments.mockResolvedValueOnce({data: []})
    const compat = await parseExistingReviewComments(octokit, 'acme', 'app', 22)
    expect(compat).toHaveLength(1)
    expect(compat[0].filename).toBe('src/report.py')
  })

  test('parses label-only confidence, deterministic marker, and summaryTotalFindings', async () => {
    const octokit = {
      pulls: {
        listReviewComments: jest.fn<any>().mockResolvedValueOnce({
          data: [
            {
              path: 'src/status.py',
              line: 12,
              body: `🟡 code | Minor\n\n*Missing strip()*\n\nStatus may include trailing whitespace.\n\n**Confidence:** High\n\n${COMMENT_TAG}`
            },
            {
              path: 'supabase/migrations/001.sql',
              line: 4,
              body: `🔴 **sql-rls** *(deterministic check)*\n\nMissing ENABLE ROW LEVEL SECURITY.\n\n**Confidence:** High (100%)\n\n${COMMENT_TAG}`
            }
          ]
        })
      },
      issues: {
        listComments: jest.fn<any>().mockResolvedValueOnce({
          data: [
            {body: `## Summary\n\n### ⚠️ Issues detected: 4\n\n${COMMENT_TAG}`}
          ]
        })
      }
    }

    const ctx = await parseExistingReviewContext(octokit, 'acme', 'app', 30)
    expect(ctx.suggestions).toHaveLength(2)
    expect(ctx.suggestions[0].confidence).toBeCloseTo(0.9, 2)
    expect(ctx.suggestions[1].deterministic).toBe(true)
    expect(ctx.summaryTotalFindings).toBe(4)
  })

  test('parses DB-aware High (100%) findings from PR review body dropdowns without duplicates', async () => {
    const octokit = {
      pulls: {
        listReviewComments: jest.fn<any>().mockResolvedValueOnce({data: []}),
        listReviews: jest.fn<any>().mockResolvedValueOnce({
          data: [
            {
              body: [
                '### ⚠️ Issues detected: 2',
                '<details>',
                '<summary>📋 Additional Review Issues (2 detected)</summary>',
                '<details>',
                '<summary>🔴 [Critical] <b>Missing RLS on r3_settlement_batches</b> — <code>supabase/migrations/20261231_r3.sql:1</code></summary>',
                '',
                'Table created without enabling RLS.',
                '',
                '**Confidence:** High (100%)',
                '</details>',
                '<details>',
                '<summary>🔴 [Critical] <b>SECURITY DEFINER exposure</b> — <code>supabase/migrations/20261231_r3.sql:12</code></summary>',
                '',
                'Function exposes EXECUTE to PUBLIC, anon.',
                '',
                '**Confidence:** High (100%)',
                '</details>',
                '</details>',
                COMMENT_TAG
              ].join('\n')
            }
          ]
        })
      },
      issues: {
        listComments: jest.fn<any>().mockResolvedValueOnce({data: []})
      }
    }

    const ctx = await parseExistingReviewContext(octokit, 'acme', 'app', 32)
    expect(ctx.summaryTotalFindings).toBe(2)
    expect(ctx.suggestions).toHaveLength(2)
    expect(ctx.suggestions[0].severity).toBe('critical')
    expect(ctx.suggestions[0].confidence).toBeCloseTo(1, 2)
    expect(ctx.suggestions[1].filename).toBe('supabase/migrations/20261231_r3.sql')
  })

  test('returns empty context safely on API error', async () => {
    const octokit = {
      pulls: {listReviewComments: jest.fn<any>().mockRejectedValue(new Error('rate limited'))},
      issues: {listComments: jest.fn<any>()}
    }
    const ctx = await parseExistingReviewContext(octokit, 'acme', 'app', 99)
    expect(ctx).toEqual({suggestions: [], summaryContext: ''})
  })
})
