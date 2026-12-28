import {parseStructuredResponse} from './schemas'

describe('parseStructuredResponse (provider-agnostic)', () => {
  it('preserves valid JSON escapes like quotes and newlines', () => {
    const raw = JSON.stringify({
      issues: [
        {
          startLine: 12,
          endLine: 14,
          severity: 'major',
          type: 'security',
          title: 'CSV formula injection',
          description: 'Values like "=CMD()" are not escaped.\nPrefix dangerous cells.',
          impact: 'Spreadsheet formula execution',
          confidence: 0.92
        }
      ],
      confidence: 0.92
    })
    const res = parseStructuredResponse(raw)
    expect(res.success).toBe(true)
    expect(res.data?.issues).toHaveLength(1)
    expect(res.data?.issues[0].description).toContain('"=CMD()"')
  })

  it('strips <think> and <reasoning> tags emitted by reasoning models', () => {
    const raw = `<think>Analyzing authorization logic...\nLine 50 misses owner check.</think>
\`\`\`json
{"startLine":50,"endLine":58,"severity":"critical","type":"security","title":"Missing ownership check","description":"Any authenticated user can modify another user's order note.","impact":"IDOR privilege escalation","confidence":0.95}
\`\`\``
    const res = parseStructuredResponse(raw)
    expect(res.success).toBe(true)
    expect(res.data?.issues).toHaveLength(1)
    expect(res.data?.issues[0].title).toBe('Missing ownership check')
  })

  it('treats explicit empty issues array as success (not parser failure)', () => {
    const res = parseStructuredResponse('{"issues": [], "confidence": 0.9}')
    expect(res.success).toBe(true)
    expect(res.data?.issues).toEqual([])
    expect(res.parserFailed).toBeUndefined()
  })

  it('normalizes cross-provider aliases, casing, and omitted impact/confidence', () => {
    const raw = JSON.stringify([
      {
        line: 22,
        severity: 'HIGH',
        category: 'auth',
        title: 'Missing admin role check',
        message: 'Endpoint honors ?all=true for non-admin actors.',
        suggestion: 'Check hasPermission(actor.role, "orders:read_all")',
        confidence: 'high'
      }
    ])
    const res = parseStructuredResponse(raw)
    expect(res.success).toBe(true)
    expect(res.data?.issues[0]).toMatchObject({
      startLine: 22,
      endLine: 22,
      severity: 'major',
      type: 'security',
      title: 'Missing admin role check',
      confidence: 0.9
    })
    expect(res.data?.issues[0].impact).toBeTruthy()
    expect(res.data?.issues[0].fix).toContain('hasPermission')
  })

  it('keeps JSON issues whose description mentions "no issues" or "looks good"', () => {
    const raw =
      '{"startLine":7,"endLine":10,"severity":"major","type":"logic","title":"NaN date bypass","description":"Valid dates have no issues and looks good, but invalid dates bypass start > end.","impact":"Unbounded export","confidence":0.88}'
    const res = parseStructuredResponse(raw)
    expect(res.success).toBe(true)
    expect(res.data?.issues).toHaveLength(1)
    expect(res.data?.issues[0].title).toBe('NaN date bypass')
  })

  it('unwraps double-encoded JSON strings returned by some providers', () => {
    const inner = JSON.stringify({
      issues: [
        {
          severity: 'major',
          type: 'security',
          title: 'Timing attack',
          description: 'Non-constant comparison',
          impact: 'Timing oracle',
          confidence: 0.9,
          startLine: 10,
          endLine: 10
        }
      ],
      confidence: 0.9
    })
    const res = parseStructuredResponse(JSON.stringify(inner))
    expect(res.success).toBe(true)
    expect(res.data?.issues).toHaveLength(1)
    expect(res.data?.issues[0].title).toBe('Timing attack')
  })
})
