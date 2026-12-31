jest.mock('p-retry', () => {
  class AbortError extends Error {
    constructor(msg: string) {
      super(msg)
      this.name = 'AbortError'
    }
  }
  const fn = async (cb: () => Promise<any>) => cb()
  return {__esModule: true, default: fn, AbortError}
})

const mockCreate = jest.fn()
jest.mock('openai', () => {
  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      chat: {
        completions: {
          create: mockCreate
        }
      }
    }))
  }
})

import {Bot, buildFallbackChain, extractResponseText} from './bot'
import {AIOptions, Options} from './options'

describe('PRIX OpenRouter Bot (buildFallbackChain & chatWithTools)', () => {
  const origKey = process.env.OPENROUTER_API_KEY

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'test-key'
    mockCreate.mockReset()
  })

  afterAll(() => {
    if (origKey) {
      process.env.OPENROUTER_API_KEY = origKey
    } else {
      delete process.env.OPENROUTER_API_KEY
    }
  })

  it('deduplicates fallback models and removes primary model', () => {
    const chain = buildFallbackChain('deepseek/deepseek-v4.1-flash', [
      'deepseek/deepseek-v4.1-flash',
      ' qwen/qwen3.7-flash ',
      'qwen/qwen3.7-flash',
      'openai/gpt-oss-120b'
    ])
    expect(chain).toEqual(['qwen/qwen3.7-flash', 'openai/gpt-oss-120b'])
  })

  it('executes a bounded tool-calling loop and tracks token usage', async () => {
    mockCreate
      .mockResolvedValueOnce({
        model: 'deepseek/deepseek-v4.1-flash',
        usage: {prompt_tokens: 100, completion_tokens: 25, total_tokens: 125, cost: 0.0001},
        choices: [
          {
            message: {
              content: '',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'get_file_slice',
                    arguments: JSON.stringify({path: 'src/a.ts', startLine: 1, endLine: 10})
                  }
                }
              ]
            }
          }
        ]
      })
      .mockResolvedValueOnce({
        model: 'deepseek/deepseek-v4.1-flash',
        usage: {
          prompt_tokens: 140,
          completion_tokens: 30,
          total_tokens: 170,
          prompt_tokens_details: {cached_tokens: 90},
          cost: 0.00012
        },
        choices: [
          {
            message: {
              content: '{"confirmed":true,"adjustedConfidence":0.9,"evidence":"src/a.ts:3"}'
            }
          }
        ]
      })

    const options = new Options(false, false, false, '10', false, false, [], '', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash', '0', '1', '5000', '2', '2')
    const bot = new Bot(options, new AIOptions('deepseek/deepseek-v4.1-flash'))
    const executeTool = jest.fn().mockResolvedValue('1: const x = 1')

    const result = await bot.chatWithTools({
      systemPrompt: 'Investigate',
      userPrompt: 'Check src/a.ts',
      tools: [],
      executeTool,
      maxTurns: 4,
      maxToolCalls: 4
    })

    expect(executeTool).toHaveBeenCalledWith('get_file_slice', {
      path: 'src/a.ts',
      startLine: 1,
      endLine: 10
    })
    expect(result.turnsUsed).toBe(2)
    expect(result.toolCalls).toHaveLength(1)
    expect(result.hitBudget).toBe(false)
    expect(result.text).toContain('"confirmed":true')

    const usage = bot.getCumulativeUsage()
    expect(usage.totalTokens).toBe(295)
    expect(usage.cachedTokens).toBe(90)
    expect(usage.costUsd).toBeCloseTo(0.00022, 6)
  })

  it('enforces maxToolCalls budget and gracefully summarizes', async () => {
    mockCreate
      .mockResolvedValueOnce({
        model: 'deepseek/deepseek-v4.1-flash',
        choices: [
          {
            message: {
              content: '',
              tool_calls: [
                {id: 'c1', type: 'function', function: {name: 't1', arguments: '{}'}},
                {id: 'c2', type: 'function', function: {name: 't2', arguments: '{}'}}
              ]
            }
          }
        ]
      })
      .mockResolvedValueOnce({
        model: 'deepseek/deepseek-v4.1-flash',
        choices: [
          {
            message: {content: '{"confirmed":false,"adjustedConfidence":0.2,"evidence":"budget cap"}'}
          }
        ]
      })

    const options = new Options(false, false, false, '10', false, false, [], '', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash', '0', '1', '5000', '2', '2')
    const bot = new Bot(options, new AIOptions('deepseek/deepseek-v4.1-flash'))
    const executeTool = jest.fn().mockResolvedValue('ok')

    const result = await bot.chatWithTools({
      systemPrompt: 'Investigate',
      userPrompt: 'Check',
      tools: [],
      executeTool,
      maxTurns: 4,
      maxToolCalls: 1
    })

    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(result.hitBudget).toBe(true)
    expect(result.toolCalls).toHaveLength(1)
    expect(result.text).toContain('"confirmed":false')
  })

  it('extractResponseText strips reasoning tags and handles array content parts', () => {
    expect(
      extractResponseText({
        choices: [{message: {content: '<think>hmm</think>{"title":"ok"}'}}]
      })
    ).toBe('{"title":"ok"}')

    expect(
      extractResponseText({
        choices: [
          {
            message: {
              content: [
                {type: 'text', text: '<reasoning>step</reasoning>'},
                {type: 'text', text: 'LGTM'}
              ]
            }
          }
        ]
      })
    ).toBe('LGTM')
  })

  it('retries once when a provider returns empty content', async () => {
    mockCreate
      .mockResolvedValueOnce({
        model: 'nvidia/nemotron-3.5-lightning:free',
        choices: [{finish_reason: 'length', message: {content: '', reasoning: 'long thought'}}]
      })
      .mockResolvedValueOnce({
        model: 'openrouter/free',
        choices: [{finish_reason: 'stop', message: {content: 'LGTM'}}]
      })

    const options = new Options(false, false, false, '10', false, false, [], '', 'openrouter/free', 'openrouter/free', '0', '1', '5000', '2', '2')
    const bot = new Bot(options, new AIOptions('openrouter/free'))
    const [text] = await bot.chat('Review this', {})

    expect(mockCreate).toHaveBeenCalledTimes(2)
    expect(text).toBe('LGTM')
  })

  it('aborts retries immediately on deterministic HTTP 400 errors', async () => {
    const err: any = new Error('Bad Request')
    err.status = 400
    mockCreate.mockRejectedValueOnce(err)

    const options = new Options(false, false, false, '10', false, false, [], '', 'openrouter/free', 'openrouter/free', '0', '3', '5000', '2', '2')
    const bot = new Bot(options, new AIOptions('openrouter/free'))
    const res = await bot.chat('hi', {})
    expect(res).toEqual(['', {}])
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  it('skips JSON mode fallback when strict json_schema times out', async () => {
    const {z} = require('zod')
    mockCreate.mockRejectedValueOnce(new Error('Request timed out.'))

    const options = new Options(false, false, false, '10', false, false, [], '', 'openrouter/free', 'openrouter/free', '0', '1', '5000', '2', '2')
    const bot = new Bot(options, new AIOptions('openrouter/free'))
    const result = await bot.chatStructured(
      'system',
      'user',
      z.object({ok: z.boolean()}),
      'test_schema',
      {type: 'object', properties: {ok: {type: 'boolean'}}, required: ['ok'], additionalProperties: false}
    )

    expect(result).toBeNull()
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  it('adds output headroom when explicit reasoning max_tokens is set', async () => {
    mockCreate.mockResolvedValueOnce({
      model: 'deepseek/deepseek-v4.1-flash-1214',
      choices: [{finish_reason: 'stop', message: {content: 'LGTM'}}]
    })

    const options = new Options(false, false, false, '10', false, false, [], '', 'deepseek/deepseek-v4.1-flash-1214', 'deepseek/deepseek-v4.1-flash-1214', '0', '0', '128000', '2', '2')
    const bot = new Bot(options, new AIOptions('deepseek/deepseek-v4.1-flash-1214'))
    await bot.chat('Review this large diff', {}, {reasoning: {enabled: true, max_tokens: 3000}})

    expect(mockCreate).toHaveBeenCalledTimes(1)
    const sentPayload = mockCreate.mock.calls[0][0]
    expect(sentPayload.reasoning).toEqual({enabled: true, max_tokens: 3000})
    expect(sentPayload.max_tokens).toBeGreaterThanOrEqual(5048)
  })
})
