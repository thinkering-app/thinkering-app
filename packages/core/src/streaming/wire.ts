import type { ProviderEvent } from '../providers/types'

/**
 * The proxy's stream to the app (docs/04 §Providers). Whatever provider
 * answers, `/api/ai` sends the same few events, and their shapes are the
 * subset of Anthropic's stream that builds before the provider layer read:
 * installed apps parse this and there is no OTA, so it is a wire contract.
 * Change it only additively.
 *
 * - `message_start` — `{ message: { model, usage: { input_tokens } } }`
 * - `content_block_delta` — `{ delta: { type: 'text_delta', text } }`, the output text
 * - `message_delta` — `{ usage: { input_tokens?, output_tokens }, delta: { stop_reason } }`;
 *   `input_tokens` only from a provider that counts input at the end, which
 *   builds before it don't read (their Inspector shows 0 input for those)
 * - `done` — `{}`: the call finished and was charged
 * - `proxy_error` — `{ message }`: `search_unavailable` or `upstream_error`
 *
 * Thinking and tool blocks are never sent: the app shows neither.
 */

export const WIRE_DONE = 'done'
export const WIRE_ERROR = 'proxy_error'

export interface WireEvent {
  event: string
  data: Record<string, unknown>
}

/** The wire event a provider event is sent as, if it's sent at all. */
export function toWireEvent(e: ProviderEvent): WireEvent | undefined {
  switch (e.type) {
    case 'start':
      return {
        event: 'message_start',
        data: {
          type: 'message_start',
          message: {
            ...(e.model !== undefined ? { model: e.model } : {}),
            usage: { input_tokens: e.inputTokens ?? 0 },
          },
        },
      }
    case 'text':
      return {
        event: 'content_block_delta',
        data: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: e.text },
        },
      }
    case 'usage':
      return {
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: e.stopReason ?? null },
          usage: {
            ...(e.inputTokens !== undefined ? { input_tokens: e.inputTokens } : {}),
            output_tokens: e.outputTokens ?? 0,
          },
        },
      }
    case 'reasoning':
    case 'tool_error':
      return undefined
  }
}

/** One wire event as SSE text. */
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}
