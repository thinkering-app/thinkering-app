import type { ProviderEvent } from '../providers/types'

/**
 * Incremental SSE parsing for the proxy's `/api/ai` stream (and Anthropic's
 * own SSE in BYO-key mode, which the proxy's is a subset of). Pure: feed it
 * decoded chunks, it emits complete events.
 */

export interface SseEvent {
  event: string
  data: string
}

export class SseParser {
  private buffer = ''

  /** Feed a decoded chunk; returns any events completed by it. */
  push(chunk: string): SseEvent[] {
    this.buffer += chunk
    const events: SseEvent[] = []
    let boundary: number
    while ((boundary = this.buffer.indexOf('\n\n')) !== -1) {
      const raw = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + 2)
      let event = 'message'
      const dataLines: string[] = []
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      }
      if (dataLines.length > 0) events.push({ event, data: dataLines.join('\n') })
    }
    return events
  }
}

/**
 * What a streamed generation adds up to: the output text, the model that
 * answered and its token counts, read from provider events (docs/04
 * §Providers), whichever provider sent them.
 */
export interface StreamTotals {
  text: string
  model: string | undefined
  inputTokens: number
  outputTokens: number
  stopReason: string | undefined
}

export function emptyTotals(): StreamTotals {
  return {
    text: '',
    model: undefined,
    inputTokens: 0,
    outputTokens: 0,
    stopReason: undefined,
  }
}

export function addEvent(totals: StreamTotals, e: ProviderEvent): StreamTotals {
  switch (e.type) {
    case 'start':
      return {
        ...totals,
        model: e.model ?? totals.model,
        inputTokens: e.inputTokens ?? totals.inputTokens,
      }
    case 'text':
      return { ...totals, text: totals.text + e.text }
    case 'usage':
      return {
        ...totals,
        inputTokens: e.inputTokens ?? totals.inputTokens,
        outputTokens: e.outputTokens ?? totals.outputTokens,
        stopReason: e.stopReason ?? totals.stopReason,
      }
    case 'reasoning':
    case 'tool_error':
      return totals
  }
}
