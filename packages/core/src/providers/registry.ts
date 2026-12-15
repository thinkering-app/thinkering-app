import type { AnyPromptTemplate } from '../prompts/types'
import { ANTHROPIC } from './anthropic'
import type { Provider, ProviderId } from './types'

export const PROVIDERS: Record<ProviderId, Provider> = {
  anthropic: ANTHROPIC,
}

/** Who answers when nothing says otherwise. */
export const DEFAULT_PROVIDER: Provider = ANTHROPIC

/** The model id a template's tier runs on, with this provider. */
export function modelFor(
  template: Pick<AnyPromptTemplate, 'tier'>,
  provider: Provider = DEFAULT_PROVIDER,
): string {
  return provider.models[template.tier]
}
