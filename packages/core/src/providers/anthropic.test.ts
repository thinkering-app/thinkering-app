import { describe, expect, it } from 'vitest'
import { addEvent, emptyTotals } from '../streaming/sse'
import { toWireEvent } from '../streaming/wire'
import { readAnthropicEvent } from './anthropic'
import type { ProviderEvent } from './types'

/** A searching Sonnet call as the Messages API streams it, trimmed to one of each event. */
const STREAM: [string, unknown][] = [
  ['message_start', { message: { model: 'claude-sonnet-5', usage: { input_tokens: 900 } } }],
  ['content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }],
  ['content_block_delta', { delta: { type: 'thinking_delta', thinking: 'Plan the reply.' } }],
  ['content_block_delta', { delta: { type: 'signature_delta', signature: 'c2ln' } }],
  ['content_block_stop', { index: 0 }],
  [
    'content_block_start',
    { content_block: { type: 'web_search_tool_result', content: [{ url: 'https://a.b' }] } },
  ],
  ['content_block_delta', { delta: { type: 'text_delta', text: '{"ok":' } }],
  ['content_block_delta', { delta: { type: 'text_delta', text: 'true}' } }],
  ['ping', {}],
  ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 120 } }],
  ['message_stop', {}],
]

const read = (stream: [string, unknown][]) =>
  stream.map(([type, data]) => readAnthropicEvent(type, data)).filter((e) => e !== undefined)

describe('readAnthropicEvent', () => {
  it('reads a stream into text, reasoning and usage, skipping the rest', () => {
    expect(read(STREAM)).toEqual<ProviderEvent[]>([
      { type: 'start', model: 'claude-sonnet-5', inputTokens: 900 },
      { type: 'reasoning', chars: 15 },
      { type: 'text', text: '{"ok":' },
      { type: 'text', text: 'true}' },
      { type: 'usage', outputTokens: 120, stopReason: 'end_turn' },
    ])
  })

  it('reads a failed search as a tool error', () => {
    const failed = { type: 'web_search_tool_result', content: { error_code: 'too_many_requests' } }
    expect(readAnthropicEvent('content_block_start', { content_block: failed })).toEqual({
      type: 'tool_error',
      code: 'too_many_requests',
    })
  })
})

describe('the proxy wire', () => {
  // Installed apps read the proxy's stream with the Anthropic reader, and an
  // app can't be updated over the air: whatever a provider sends has to come
  // out the other side of the wire as the same text and counts.
  it('round-trips through the reader installed apps use', () => {
    const sent = read(STREAM)
    const received = sent
      .map(toWireEvent)
      .filter((w) => w !== undefined)
      .map((w) => readAnthropicEvent(w.event, JSON.parse(JSON.stringify(w.data))))
      .filter((e) => e !== undefined)
    expect(received.reduce(addEvent, emptyTotals())).toEqual(sent.reduce(addEvent, emptyTotals()))
    expect(received.reduce(addEvent, emptyTotals())).toMatchObject({
      text: '{"ok":true}',
      model: 'claude-sonnet-5',
      inputTokens: 900,
      outputTokens: 120,
    })
  })

  it('never sends thinking or tool blocks', () => {
    expect(toWireEvent({ type: 'reasoning', chars: 10 })).toBeUndefined()
    expect(toWireEvent({ type: 'tool_error', code: 'x' })).toBeUndefined()
  })
})
