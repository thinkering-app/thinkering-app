import { anthropicRequestFields, type AnthropicRequestFields } from '../providers/anthropic'
import { openAiChatRequestFields, type OpenAiChatRequestFields } from '../providers/openai-chat'
import { DEFAULT_PROVIDER } from '../providers/registry'
import type { Provider } from '../providers/types'
import type { AnyPromptTemplate, RenderedPrompt } from './types'

/**
 * The request fields a template decides — model, limits, thinking, sampling,
 * server tools — in the provider's wire shape (docs/04 §Providers). The proxy,
 * the BYO-key client and the prompt scripts all build from this, so a live run
 * is the call the app makes; each caller adds only its own messages and stream
 * flag. Plain JSON: packages/core has no SDK dependency.
 */
export type ModelRequestFields = AnthropicRequestFields | OpenAiChatRequestFields

export function modelRequestFields(
  template: AnyPromptTemplate,
  provider: Provider = DEFAULT_PROVIDER,
): ModelRequestFields {
  switch (provider.protocol) {
    case 'anthropic-messages':
      return anthropicRequestFields(template, provider)
    case 'openai-chat':
      return openAiChatRequestFields(template, provider)
  }
}

/**
 * The repair round-trip (docs/04 §Failure handling): the invalid output and
 * its validation errors appended as two more turns. Built here so the proxy
 * and the BYO-key client send the same words.
 */
export function withRepairTurn(
  rendered: RenderedPrompt,
  repair: { previousText: string; issues: readonly string[] } | undefined,
): RenderedPrompt {
  if (!repair) return rendered
  return {
    ...rendered,
    messages: [
      ...rendered.messages,
      { role: 'assistant', content: repair.previousText },
      {
        role: 'user',
        content: `That response failed validation:\n${repair.issues.map((i) => `- ${i}`).join('\n')}\nRe-emit the complete corrected JSON object only.`,
      },
    ],
  }
}

/**
 * How long a call that searches the web may run before it is stopped (docs/04
 * §Usage metering). Web search runs its whole loop inside one request, so
 * nothing else bounds it: a search that keeps failing retries until the
 * server gives up, and one recorded run spent 13 minutes and 36k output
 * tokens producing nothing. Under the proxy's 300-second `maxDuration`, so
 * the proxy stops the call and settles it rather than being killed mid-stream;
 * at low effort a good G4 search has taken under two and a half minutes.
 */
export const SEARCH_DEADLINE_MS = 240_000
