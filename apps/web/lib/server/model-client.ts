import Anthropic from '@anthropic-ai/sdk'
import {
  ANTHROPIC,
  anthropicMessagesBody,
  openAiChatBody,
  openAiChatReader,
  readAnthropicEvent,
  readOpenAiChatResponse,
  serverToolError,
  SseParser,
  type AnyPromptTemplate,
  type Provider,
  type ProviderEvent,
  type RenderedPrompt,
} from '@thinkering/core'
import type { ServerDeps } from './deps'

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

/** The client for the deployment's provider. */
export function modelClientFor(
  deps: Pick<ServerDeps, 'provider' | 'providerKey' | 'anthropic' | 'fetch'>,
): ModelClient {
  switch (deps.provider.protocol) {
    case 'anthropic-messages':
      return anthropicClient(deps.anthropic)
    case 'openai-chat':
      return openAiChatClient(deps.provider, deps.providerKey, deps.fetch)
  }
}

/** The provider refused the call, or it couldn't be made: either way nothing ran. */
export class ProviderRejection extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message)
    this.name = status === undefined ? 'ProviderRejection' : `ProviderRejection:${status}`
  }
}

/** Statuses worth another try, as the Anthropic SDK retries them. */
const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504])
const MAX_RETRIES = 2

/**
 * Chat Completions over fetch: no SDK, so the same code serves every provider
 * that speaks the protocol. Retries like the Anthropic SDK does — twice, with
 * backoff, on a rate limit or a server error, before anything has streamed.
 */
export function openAiChatClient(
  provider: Provider,
  key: () => string | undefined,
  doFetch: typeof fetch,
): ModelClient {
  const post = async (body: unknown, opts: CallOptions, signal: AbortSignal | undefined) => {
    const apiKey = key()
    if (!apiKey) throw new ProviderRejection(`${provider.apiKeyEnv} is not set`)
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(provider.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      })
      if (res.ok) return res
      // Only the status is kept: the body may echo the request.
      await res.body?.cancel()
      if (opts.noRetries || attempt >= MAX_RETRIES || !RETRYABLE.has(res.status))
        throw new ProviderRejection(`${provider.id} answered ${res.status}`, res.status)
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt))
    }
  }

  return {
    provider,
    async complete(template, rendered, opts = {}) {
      const res = await post(
        openAiChatBody(template, rendered, provider, { stream: false }),
        opts,
        opts.signal,
      )
      return readOpenAiChatResponse(await res.json())
    },
    async stream(template, rendered, opts = {}) {
      const controller = new AbortController()
      const forward = () => controller.abort()
      opts.signal?.addEventListener('abort', forward)
      if (opts.signal?.aborted) controller.abort()
      let res: Response
      try {
        res = await post(
          openAiChatBody(template, rendered, provider, { stream: true }),
          opts,
          controller.signal,
        )
      } catch (e) {
        opts.signal?.removeEventListener('abort', forward)
        throw e
      }
      if (!res.body) throw new Error(`${provider.id} sent no stream`)
      const body = res.body
      return {
        async *[Symbol.asyncIterator]() {
          const reader = body.getReader()
          const decoder = new TextDecoder()
          const parser = new SseParser()
          const read = openAiChatReader()
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) return
              for (const event of parser.push(decoder.decode(value, { stream: true }))) {
                if (event.data === '[DONE]') return
                let chunk: unknown
                try {
                  chunk = JSON.parse(event.data)
                } catch {
                  continue
                }
                yield* read(chunk)
              }
            }
          } finally {
            // Leaving early — the caller stopped reading — stops the request.
            controller.abort()
            opts.signal?.removeEventListener('abort', forward)
          }
        },
        abort: () => controller.abort(),
      }
    },
    isRejection: (error) => error instanceof ProviderRejection,
  }
}
