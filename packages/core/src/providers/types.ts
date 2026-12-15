import type { PromptTier } from '../prompts/types'

/**
 * A model provider (docs/04 §Providers): who answers a generation. Templates
 * name a tier and abstract tools; a provider says which model serves each tier
 * and which wire protocol carries the call. Plain data, so the proxy, the
 * BYO-key client and the prompt scripts all read the same entry.
 */

export type ProviderId = 'anthropic'

/** The request and stream format a provider speaks. */
export type ProviderProtocol = 'anthropic-messages'

export interface Provider {
  id: ProviderId
  protocol: ProviderProtocol
  /** The model that serves each tier (D11). */
  models: Record<PromptTier, string>
  /**
   * List prices of the strong tier, USD per million tokens. Only for the rough
   * dollar figure in spend alerts: most calls are strong, so it runs high.
   */
  approxUsdPerMtok: { input: number; output: number }
}

/**
 * One step of a streamed generation, whatever the provider's wire format.
 * Each protocol adapter reads its own events into these, so metering, search
 * failures and the proxy's stream don't depend on which provider answered.
 */
export type ProviderEvent =
  | { type: 'start'; model?: string; inputTokens?: number }
  | { type: 'text'; text: string }
  /** Thinking, billed as output but never shown; only its length is kept. */
  | { type: 'reasoning'; chars: number }
  | { type: 'usage'; outputTokens?: number; stopReason?: string }
  /** A server tool (web search) failed; the call should stop (docs/04). */
  | { type: 'tool_error'; code: string }
