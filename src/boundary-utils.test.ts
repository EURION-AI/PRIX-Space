import {
  normalizeNewlines,
  safeSha256Short,
  clampLine,
  smartTruncateCode,
  smartTruncateText,
  splitOversizedHunk,
  splitMarkdownForGithub,
  capGithubBody,
  extractRelevantHunkWindow,
  capTailLines
} from './boundary-utils'
import {patchStartEndLine} from './review/patch-parser'

describe('boundary-utils', () => {
  describe('normalizeNewlines', () => {
    it('normalizes CRLF and bare CR to LF', () => {
      expect(normalizeNewlines('a\r\nb\rc\nd')).toBe('a\nb\nc\nd')
      expect(normalizeNewlines('')).toBe('')
    })
  })

  describe('safeSha256Short', () => {
    it('produces deterministic hex digests of requested length', () => {
      const a = safeSha256Short('hello world', 16)
      const b = safeSha256Short('hello world', 16)
      const c = safeSha256Short('hello world!', 16)
      expect(a).toBe(b)
      expect(a).not.toBe(c)
      expect(a).toMatch(/^[0-9a-f]{16}$/)
      expect(safeSha256Short('x', 4)).toHaveLength(8) // clamped min 8
    })
  })

  describe('clampLine', () => {
    it('clamps invalid and out-of-range lines safely', () => {
      expect(clampLine(0, 10)).toBe(1)
      expect(clampLine(-5, 10)).toBe(1)
      expect(clampLine(NaN, 10)).toBe(1)
      expect(clampLine(999, 10)).toBe(10)
      expect(clampLine(5, 10)).toBe(5)
      expect(clampLine(5, 0)).toBe(1)
    })
  })

  describe('smartTruncateCode', () => {
    it('returns input unchanged when within limit', () => {
      const code = 'function a() {\n  return 1\n}'
      expect(smartTruncateCode(code, 500)).toBe(code)
    })

    it('cuts between top-level functions instead of mid-function', () => {
      const code = [
        'export function alpha(x: number) {',
        '  const y = x + 1;',
        '  return y * 2;',
        '}',
        '',
        'export function beta(msg: string) {',
        '  const note = "braces } inside { string";',
        '  return note + msg;',
        '}',
        '',
        'export function gamma() {',
        '  return "very long tail ".repeat(20);',
        '}'
      ].join('\n')

      const truncated = smartTruncateCode(code, 220)
      expect(truncated).toContain('export function alpha')
      expect(truncated).toContain('export function beta')
      expect(truncated).toContain('return note + msg;')
      expect(truncated).not.toContain('export function gamma')
      expect(truncated).toContain('truncated at boundary')
    })

    it('cuts on whitespace for a single oversized line', () => {
      const single = 'word '.repeat(80).trim()
      const truncated = smartTruncateCode(single, 80)
      expect(truncated.length).toBeLessThanOrEqual(80)
      expect(truncated).toContain('truncated at boundary')
      expect(truncated).not.toMatch(/wo\n\.\.\./)
    })

    it('handles empty/zero maxLength cleanly', () => {
      expect(smartTruncateCode('abc', 0)).toBe('')
    })

    it('keeps leading comments and JSDoc attached to the next declaration', () => {
      const code = [
        'export function alpha() {',
        `  const pad = "${'x'.repeat(160)}";`,
        '  return pad;',
        '}',
        '',
        '/**',
        ' * Beta documentation header.',
        ' */',
        '// inline note for beta',
        'export function beta() {',
        `  return "${'y'.repeat(220)}";`,
        '}'
      ].join('\n')

      const truncated = smartTruncateCode(code, 330)
      expect(truncated).toContain('export function alpha()')
      expect(truncated).not.toContain('Beta documentation header')
      expect(truncated).not.toContain('inline note for beta')
      expect(truncated).not.toContain('export function beta()')
    })
  })

  describe('smartTruncateText', () => {
    it('prefers paragraph or sentence boundaries over mid-sentence cuts', () => {
      const text =
        'First sentence explains the bug clearly. Second sentence describes the security impact in detail. Third sentence should be omitted cleanly without cutting mid-word.'
      const out = smartTruncateText(text, 120)
      expect(out).toContain('Second sentence describes the security impact in detail.')
      expect(out).not.toContain('Third sentence')
      expect(out).toContain('[truncated]')
    })

    it('prefers paragraph breaks when present', () => {
      const text =
        'Paragraph one has full context.\n\nParagraph two has extra details that are too long to fit here.'
      const out = smartTruncateText(text, 65)
      expect(out.startsWith('Paragraph one has full context.')).toBe(true)
      expect(out).not.toContain('Paragraph two')
    })
  })

  describe('splitOversizedHunk', () => {
    it('keeps small hunks intact', () => {
      const hunk = '@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2'
      expect(splitOversizedHunk(hunk, 1000)).toEqual([hunk])
    })

    it('splits a large hunk into valid sub-hunks with accurate line headers', () => {
      const lines = ['@@ -10,60 +10,60 @@']
      for (let i = 0; i < 6; i++) {
        lines.push(`+export function fn${i}() {`)
        for (let j = 0; j < 8; j++) {
          lines.push(`+  const val${j} = ${j} * 100000; // padding line for size check`)
        }
        lines.push('+  return true;')
        lines.push('+}')
      }
      const big = lines.join('\n')
      const chunks = splitOversizedHunk(big, 800)

      expect(chunks.length).toBeGreaterThan(1)
      let expectedNewLine = 10
      for (const chunk of chunks) {
        const info = patchStartEndLine(chunk)
        expect(info).not.toBeNull()
        expect(info!.newHunk.startLine).toBe(expectedNewLine)
        expectedNewLine = info!.newHunk.endLine + 1
      }
      expect(expectedNewLine).toBe(10 + lines.length - 1)
    })

    it('handles non-@@ fallback text on line boundaries', () => {
      const text = Array.from({length: 20}, (_, i) => `line-${i}-${'x'.repeat(20)}`).join('\n')
      const chunks = splitOversizedHunk(text, 250)
      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks.join('\n')).toBe(text)
    })

    it('keeps leading comments attached to the declaration in the next sub-hunk', () => {
      const lines = ['@@ -1,0 +1,40 @@']
      for (let i = 0; i < 4; i++) {
        lines.push(`+// Doc comment for handler ${i}`)
        lines.push(`+export function handler${i}() {`)
        for (let j = 0; j < 7; j++) {
          lines.push(`+  const val${j} = ${j} * 100000; // padding line for size check`)
        }
        lines.push('+  return true;')
        lines.push('+}')
      }
      const chunks = splitOversizedHunk(lines.join('\n'), 950)
      expect(chunks.length).toBeGreaterThan(1)
      for (let c = 1; c < chunks.length; c++) {
        const firstBodyLine = chunks[c].split('\n')[1]
        expect(firstBodyLine).toMatch(/^\+\/\/ Doc comment for handler \d+$/)
      }
    })
  })

  describe('splitMarkdownForGithub', () => {
    it('keeps short markdown as single part', () => {
      expect(splitMarkdownForGithub('hello', 100)).toEqual(['hello'])
    })

    it('splits long markdown inside a code fence while closing and reopening fences', () => {
      const lines = ['```ts', ...Array.from({length: 120}, (_, i) => `const x${i} = ${i}; // code line`), '```']
      const parts = splitMarkdownForGithub(lines.join('\n'), 1200)
      expect(parts.length).toBeGreaterThan(1)
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(1200)
        const fences = part.match(/^```/gm) || []
        expect(fences.length % 2).toBe(0)
      }
    })
  })

  describe('capGithubBody', () => {
    it('closes unclosed details tags and code fences below cap', () => {
      const body = '<details>\n<summary>Findings</summary>\n\n```js\n' + 'const a = 1;\n'.repeat(200)
      const capped = capGithubBody(body, 900)
      expect(capped.length).toBeLessThanOrEqual(900)
      expect(capped).toContain('```')
      expect(capped).toContain('</details>')
      expect(capped).toContain('Output truncated')
    })
  })

  describe('extractRelevantHunkWindow', () => {
    it('extracts lines far beyond char 12,000 for Pass-2 verification', () => {
      const lines = ['@@ -1,500 +1,500 @@']
      for (let i = 1; i <= 500; i++) {
        lines.push(`+${i}: const row${i} = "${'a'.repeat(35)}";`)
      }
      lines[480] = '+480: const sql = `SELECT * FROM users WHERE id = ${userId}`;'
      const bigDiff = lines.join('\n')
      expect(bigDiff.length).toBeGreaterThan(15000)

      const win = extractRelevantHunkWindow(bigDiff, 480, 480, 3000, 10)
      expect(win).toContain('480: const sql')
      expect(win).toContain('@@ -1,500 +1,500 @@')
      expect(win.length).toBeLessThanOrEqual(3000)
    })
  })

  describe('capTailLines', () => {
    it('retains the newest whole lines within budget', () => {
      const log = Array.from({length: 20}, (_, i) => `- [major] Finding number ${i}`).join('\n')
      const capped = capTailLines(log, 160)
      expect(capped).toContain('earlier findings omitted')
      expect(capped).toContain('Finding number 19')
      expect(capped).not.toContain('Finding number 0')
      expect(capped.length).toBeLessThanOrEqual(160)
    })

    it('handles single oversized line and non-positive maxChars', () => {
      expect(capTailLines('abc', 0)).toBe('')
      expect(capTailLines('short', 100)).toBe('short')
      const single = 'a very long finding description '.repeat(10)
      const capped = capTailLines(single, 80)
      expect(capped).toContain('earlier findings omitted')
      expect(capped.length).toBeLessThanOrEqual(80)
    })
  })

  describe('additional boundary edge cases', () => {
    it('ignores braces inside block comments, single quotes, and template literals', () => {
      const code = [
        '/* fake { opening brace',
        '   still inside comment } */',
        'export function first() {',
        "  const a = '{';",
        '  const b = `escaped \\` { }`;',
        '  return a + b;',
        '}',
        '',
        'export function second() {',
        `  return "${'second body '.repeat(15)}";`,
        '}'
      ].join('\n')
      const truncated = smartTruncateCode(code, 220)
      expect(truncated).toContain('export function first()')
      expect(truncated).not.toContain('export function second()')
    })

    it('handles splitOversizedHunk with no-newline markers and blank-line fallback', () => {
      const lines = ['@@ -1,20 +1,20 @@']
      for (let i = 0; i < 12; i++) {
        lines.push(`+const row_${i} = "${'x'.repeat(30)}"`)
        if (i === 5) lines.push(' ')
      }
      lines.push('\\ No newline at end of file')
      const chunks = splitOversizedHunk(lines.join('\n'), 300)
      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks[chunks.length - 1]).toContain('\\ No newline at end of file')
    })

    it('splits markdown cleanly at <details> boundaries', () => {
      const block = '<details>\n<summary>Item</summary>\n\n' + 'detail text '.repeat(30) + '\n</details>'
      const md = [block, block, block, block].join('\n')
      const parts = splitMarkdownForGithub(md, 900)
      expect(parts.length).toBeGreaterThan(1)
      for (const p of parts) {
        expect(p.length).toBeLessThanOrEqual(900)
      }
    })

    it('falls back gracefully in extractRelevantHunkWindow when no line markers match', () => {
      const text = Array.from({length: 40}, (_, i) => `plain line ${i} ${'k'.repeat(20)}`).join('\n')
      const out = extractRelevantHunkWindow(text, 10, 12, 300)
      expect(out.length).toBeLessThanOrEqual(300)
      expect(out).toContain('plain line 0')
    })

    it('handles smartTruncateText word fallback and zero length', () => {
      expect(smartTruncateText('abc', 0)).toBe('')
      expect(smartTruncateText('hello', 50)).toBe('hello')
      const noPunct = Array.from({length: 40}, (_, i) => `token${i}`).join(' ')
      const out = smartTruncateText(noPunct, 90)
      expect(out.length).toBeLessThanOrEqual(90)
      expect(out).toContain('[truncated]')
    })
  })
})
