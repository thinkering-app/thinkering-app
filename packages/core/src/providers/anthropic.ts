import type { AnyPromptTemplate, PromptEffort, RenderedPrompt } from '../prompts/types'
import type { Provider, ProviderEvent } from './types'

/**
 * The `anthropic-messages` protocol (docs/04 §Providers): Anthropic's Messages
 * API request body and stream events, in plain JSON. packages/core has no SDK
 * dependency; the proxy, the BYO-key client and the prompt scripts each send
 * this body with their own transport.
 */

/** Anthropic's Messages API: the default provider, and the only one BYO key speaks. */
export const ANTHROPIC: Provider = {
  id: 'anthropic',
  protocol: 'anthropic-messages',
  endpoint: 'https://api.anthropic.com/v1/messages',
  apiKeyEnv: 'ANTHROPIC_API_KEY',
  models: {
    strong: 'claude-sonnet-5',
    fast: 'claude-haiku-4-5',
  },
  capabilities: { webSearch: true },
  // Sonnet 5 list prices.
  approxUsdPerMtok: { input: 2, output: 10 },
}

/**
 * The Messages API fields a template decides — model, limits, thinking,
 * sampling, server tools — in wire shape.
 */
export interface AnthropicRequestFields {
  model: string
  max_tokens: number
  thinking?: { type: 'adaptive' }
  output_config?: { effort: PromptEffort }
  temperature?: number
  tools?: { type: 'web_search_20260209'; name: 'web_search'; max_uses: number }[]
}

export interface AnthropicMessagesBody extends AnthropicRequestFields {
  system: { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }[]
  messages: { role: 'user' | 'assistant'; content: string }[]
}

export function anthropicRequestFields(
  template: AnyPromptTemplate,
  provider: Provider = ANTHROPIC,
): AnthropicRequestFields {
  return {
    model: provider.models[template.tier],
    max_tokens: template.maxTokens,
    ...(template.effort
      ? { thinking: { type: 'adaptive' as const }, output_config: { effort: template.effort } }
      : {}),
    // Sonnet 5 rejects sampling parameters; temperature is fast-tier only.
    ...(template.tier === 'fast' && template.temperature !== undefined
      ? { temperature: template.temperature }
      : {}),
    ...(template.tools?.webSearch
      ? {
          tools: [
            {
              type: 'web_search_20260209' as const,
              name: 'web_search' as const,
              max_uses: template.tools.webSearch.maxUses,
            },
          ],
        }
      : {}),
  }
}

/** The whole request body, less `stream`: the template's fields plus the rendered prompt. */
export function anthropicMessagesBody(
  template: AnyPromptTemplate,
  rendered: RenderedPrompt,
  provider: Provider = ANTHROPIC,
): AnthropicMessagesBody {
  return {
    ...anthropicRequestFields(template, provider),
    system: rendered.system.map((b) => ({
      type: 'text' as const,
      text: b.text,
      ...(b.cache ? { cache_control: { type: 'ephemeral' as const } } : {}),
    })),
    messages: rendered.messages.map((m) => ({ role: m.role, content: m.content })),
  }
}

/**
 * The error code of a failed server tool, if this content block is one.
 *
 * Server tools don't raise. A search that was rate limited or ran out of uses
 * comes back as a normal 200 whose tool-result block holds a single error
 * object instead of a list of results, so an outage is indistinguishable from
 * a good answer unless it is looked for. The first one ends the call: the
 * model otherwise keeps searching into the same error, paid for each time.
 */
export function serverToolError(block: unknown): string | undefined {
  const { type, content } = (block ?? {}) as { type?: string; content?: unknown }
  if (type !== 'web_search_tool_result' && type !== 'web_fetch_tool_result') return undefined
  // Success is a list of results; failure is one object carrying `error_code`.
  if (content === null || typeof content !== 'object' || Array.isArray(content)) return undefined
  return (content as { error_code?: string }).error_code ?? 'unknown'
}

/**
 * Reads one Messages API stream event (as parsed JSON, or the SDK's object of
 * the same shape) into a provider event. Events nothing downstream needs —
 * block boundaries, signatures, pings — read as undefined.
 */
export function readAnthropicEvent(type: string, data: unknown): ProviderEvent | undefined {
  const d = (data ?? {}) as {
    message?: { model?: string; usage?: { input_tokens?: number } }
    content_block?: unknown
    delta?: { type?: string; text?: string; thinking?: string; stop_reason?: string | null }
    usage?: { input_tokens?: number; output_tokens?: number }
  }
  switch (type) {
    case 'message_start':
      return {
        type: 'start',
        ...(d.message?.model !== undefined ? { model: d.message.model } : {}),
        ...(d.message?.usage?.input_tokens !== undefined
          ? { inputTokens: d.message.usage.input_tokens }
          : {}),
      }
    case 'content_block_start': {
      const code = serverToolError(d.content_block)
      return code === undefined ? undefined : { type: 'tool_error', code }
    }
    case 'content_block_delta':
      if (d.delta?.type === 'text_delta' && typeof d.delta.text === 'string')
        return { type: 'text', text: d.delta.text }
      // Thinking is billed as output, so its length counts toward a cancelled
      // call's charge; the signature that follows it is a blob, not tokens.
      if (d.delta?.type === 'thinking_delta' && typeof d.delta.thinking === 'string')
        return { type: 'reasoning', chars: d.delta.thinking.length }
      return undefined
    case 'message_delta':
      // Counts here are cumulative. Input tokens appear when the stream
      // reports them at the end: the proxy's own stream does for a provider
      // that only counts input then, and Anthropic does for a call whose
      // server tools ran more turns than `message_start` knew of.
      return {
        type: 'usage',
        ...(d.usage?.input_tokens !== undefined ? { inputTokens: d.usage.input_tokens } : {}),
        ...(d.usage?.output_tokens !== undefined ? { outputTokens: d.usage.output_tokens } : {}),
        ...(d.delta?.stop_reason ? { stopReason: d.delta.stop_reason } : {}),
      }
    default:
      return undefined
  }
}
