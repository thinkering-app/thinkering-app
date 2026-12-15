import Anthropic from '@anthropic-ai/sdk'
import {
  ANTHROPIC,
  anthropicMessagesBody,
  readAnthropicEvent,
  serverToolError,
  type AnyPromptTemplate,
  type Provider,
  type ProviderEvent,
  type RenderedPrompt,
} from '@thinkering/core'

/**
 * How the proxy reaches a provider (docs/04 §Providers). The route renders the
 * prompt and meters; a client sends it in its provider's protocol and reads the
 * answer back as provider events, so the route never sees a provider's wire
 * format. One implementation per protocol.
 */

export interface CallOptions {
  signal?: AbortSignal
  /**
   * Don't let the transport retry. A kind that searches the web turns one
   * rate-limited call into three otherwise, each running its own searches
   * and each billed (docs/04 §Usage metering).
   */
  noRetries?: boolean
}

export interface ModelResult {
  text: string
  model: string
  stopReason: string | null
  inputTokens: number
  outputTokens: number
  /** The first failed server tool, if the search broke. */
  toolError?: string
}

/** A generation in flight. Leaving the loop early stops it, as `abort` does. */
export interface ModelStream extends AsyncIterable<ProviderEvent> {
  abort(): void
}

export interface ModelClient {
  provider: Provider
  complete(
    template: AnyPromptTemplate,
    rendered: RenderedPrompt,
    opts?: CallOptions,
  ): Promise<ModelResult>
  stream(
    template: AnyPromptTemplate,
    rendered: RenderedPrompt,
    opts?: CallOptions,
  ): Promise<ModelStream>
  /**
   * The provider answered with an error status — rejected, rate limited,
   * overloaded — so nothing ran. A connection error or timeout is not one: a
   * response the provider billed for may have been lost.
   */
  isRejection(error: unknown): boolean
}

/**
 * `sdk` is called only when a call is made: the SDK refuses to construct
 * without a key, and a refused or over-budget request never needs one.
 */
export function anthropicClient(sdk: () => Anthropic): ModelClient {
  const options = (opts: CallOptions) => ({
    ...(opts.noRetries ? { maxRetries: 0 } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  return {
    provider: ANTHROPIC,
    async complete(template, rendered, opts = {}) {
      const message = await sdk().messages.create(
        anthropicMessagesBody(template, rendered) as Anthropic.MessageCreateParamsNonStreaming,
        options(opts),
      )
      let toolError: string | undefined
      for (const block of message.content) toolError ??= serverToolError(block)
      return {
        text: message.content
          .filter((b): b is Anthropic.TextBlock => b.type === 'text')
          .map((b) => b.text)
          .join(''),
        model: message.model,
        stopReason: message.stop_reason,
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        ...(toolError !== undefined ? { toolError } : {}),
      }
    },
    async stream(template, rendered, opts = {}) {
      const upstream = await sdk().messages.create(
        {
          ...(anthropicMessagesBody(template, rendered) as Anthropic.MessageCreateParamsStreaming),
          stream: true,
        },
        options(opts),
      )
      return {
        // Returning from this generator returns from the SDK's, which aborts
        // the request.
        async *[Symbol.asyncIterator]() {
          for await (const event of upstream) {
            const read = readAnthropicEvent(event.type, event)
            if (read !== undefined) yield read
          }
        },
        abort: () => upstream.controller.abort(),
      }
    },
    isRejection: (error) => error instanceof Anthropic.APIError && error.status !== undefined,
  }
}
