import type { AnyPromptTemplate } from '../prompts/types'
import { ANTHROPIC } from './anthropic'
import { DEEPSEEK } from './openai-chat'
import { PROVIDER_IDS, type Provider, type ProviderId } from './types'

export const PROVIDERS: Record<ProviderId, Provider> = {
  anthropic: ANTHROPIC,
  deepseek: DEEPSEEK,
}

/** Who answers when nothing says otherwise. */
export const DEFAULT_PROVIDER: Provider = ANTHROPIC

/**
 * The provider a setting names (`AI_PROVIDER` on the server,
 * `EXPO_PUBLIC_PROXY_PROVIDER` in the app). Unset means the default; a name
 * that isn't a provider is undefined, for the caller to refuse loudly.
 */
export function providerNamed(name: string | undefined): Provider | undefined {
  if (name === undefined || name === '') return DEFAULT_PROVIDER
  const id = PROVIDER_IDS.find((p) => p === name)
  return id ? PROVIDERS[id] : undefined
}

/** The model id a template's tier runs on, with this provider. */
export function modelFor(
  template: Pick<AnyPromptTemplate, 'tier'>,
  provider: Provider = DEFAULT_PROVIDER,
): string {
  return provider.models[template.tier]
}

/** Whether a kind can run on this provider: one that searches needs search. */
export function supportsKind(
  template: Pick<AnyPromptTemplate, 'tools'>,
  provider: Provider,
): boolean {
  return !template.tools?.webSearch || provider.capabilities.webSearch
}
