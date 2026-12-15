import { describe, expect, it } from 'vitest'
import { addEvent, emptyTotals } from '../streaming/sse'
import { toWireEvent } from '../streaming/wire'
import { readAnthropicEvent } from './anthropic'
import { openAiChatReader } from './openai-chat'
import type { ProviderEvent } from './types'

/** A thinking DeepSeek call as Chat Completions streams it, trimmed. */
const CHUNKS = [
  { model: 'deepseek-v4-pro', choices: [{ delta: { role: 'assistant', content: '' } }] },
  { model: 'deepseek-v4-pro', choices: [{ delta: { reasoning_content: 'Plan it.' } }] },
  { model: 'deepseek-v4-pro', choices: [{ delta: { content: '{"ok":' } }] },
  { model: 'deepseek-v4-pro', choices: [{ delta: { content: 'true}' } }] },
  {
    model: 'deepseek-v4-pro',
    choices: [{ delta: { content: '' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020 },
  },
]

describe('openAiChatReader', () => {
  it('reads a stream into one start, reasoning, text, then counts at the end', () => {
    const read = openAiChatReader()
    expect(CHUNKS.flatMap(read)).toEqual<ProviderEvent[]>([
      { type: 'start', model: 'deepseek-v4-pro' },
      { type: 'reasoning', chars: 8 },
      { type: 'text', text: '{"ok":' },
      { type: 'text', text: 'true}' },
      { type: 'usage', inputTokens: 900, outputTokens: 120, stopReason: 'stop' },
    ])
  })

  // The app reads the proxy's stream with the Anthropic reader (wire.ts), so
  // a DeepSeek call has to arrive as the same text and counts, input included.
  it('reaches the app through the proxy wire intact', () => {
    const sent = CHUNKS.flatMap(openAiChatReader())
    const received = sent
      .map(toWireEvent)
      .filter((w) => w !== undefined)
      .map((w) => readAnthropicEvent(w.event, JSON.parse(JSON.stringify(w.data))))
      .filter((e) => e !== undefined)
    expect(received.reduce(addEvent, emptyTotals())).toEqual({
      text: '{"ok":true}',
      model: 'deepseek-v4-pro',
      inputTokens: 900,
      outputTokens: 120,
      stopReason: 'stop',
    })
  })
})
