import type { Provider } from './types'

/** Anthropic's Messages API: the default provider, and the only one BYO key speaks. */
export const ANTHROPIC: Provider = {
  id: 'anthropic',
  protocol: 'anthropic-messages',
  models: {
    strong: 'claude-sonnet-5',
    fast: 'claude-haiku-4-5',
  },
  // Sonnet 5 list prices.
  approxUsdPerMtok: { input: 2, output: 10 },
}
