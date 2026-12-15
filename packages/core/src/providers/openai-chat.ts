import type { AnyPromptTemplate, PromptEffort, RenderedPrompt } from '../prompts/types'
import type { Provider, ProviderEvent } from './types'

/**
 * The `openai-chat` protocol (docs/04 §Providers): the Chat Completions shape
 * most providers other than Anthropic speak, in plain JSON. One adapter for
 * all of them; what differs between them lives in their `Provider` entry.
 */

/** DeepSeek's Chat Completions API (api-docs.deepseek.com). Its servers are in mainland China. */
export const DEEPSEEK: Provider = {
  id: 'deepseek',
  protocol: 'openai-chat',
  endpoint: 'https://api.deepseek.com/chat/completions',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  models: {
    strong: 'deepseek-v4-pro',
    fast: 'deepseek-flash',
  },
  // It has a search tool (`deepseek_web_search`), but G4 and G12 haven't been
  // tried on it, nor how it reports a failed search; until then they don't run.
  capabilities: { webSearch: false },
  // deepseek-v4-pro at peak hours, as of December 2026; off-peak is half.
  approxUsdPerMtok: { input: 1.32, output: 3.96 },
}

export interface OpenAiChatRequestFields {
  model: string
  max_tokens: number
  /**
   * How hard it thinks: the template's effort on strong kinds, `none` on fast
   * ones, which take none (docs/04 §Thinking). DeepSeek thinks unless told
   * otherwise, like Sonnet 5.
   */
  reasoning_effort: PromptEffort | 'none'
  temperature?: number
  /**
   * Every kind answers in JSON, so JSON mode is always on. It needs the word
   * "json" in the prompt, which every template has (asserted in prompts.test.ts).
   */
  response_format: { type: 'json_object' }
}

export interface OpenAiChatBody extends OpenAiChatRequestFields {
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[]
  stream?: boolean
  stream_options?: { include_usage: boolean }
}

export function openAiChatRequestFields(
  template: AnyPromptTemplate,
  provider: Provider,
): OpenAiChatRequestFields {
  return {
    model: provider.models[template.tier],
    max_tokens: template.maxTokens,
    reasoning_effort: template.effort ?? 'none',
    ...(template.tier === 'fast' && template.temperature !== undefined
      ? { temperature: template.temperature }
      : {}),
    response_format: { type: 'json_object' },
  }
}

/**
 * The whole request body. The system blocks become one system message: there
 * are no cache breakpoints to keep, since these providers cache on their own.
 */
export function openAiChatBody(
  template: AnyPromptTemplate,
  rendered: RenderedPrompt,
  provider: Provider,
  opts: { stream: boolean },
): OpenAiChatBody {
  return {
    ...openAiChatRequestFields(template, provider),
    messages: [
      { role: 'system', content: rendered.system.map((b) => b.text).join('\n\n') },
      ...rendered.messages.map((m) => ({ role: m.role, content: m.content })),
    ],
    ...(opts.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  }
}

interface ChatUsage {
  prompt_tokens?: number
  completion_tokens?: number
}

interface ChatChunk {
  model?: string
  choices?: {
    delta?: { content?: string | null; reasoning_content?: string | null }
    finish_reason?: string | null
  }[]
  usage?: ChatUsage | null
}

/**
 * A reader for one streamed call: each `data:` line, parsed, in order. Stateful
 * only to send `start` once. The closing `data: [DONE]` isn't JSON and is
 * never passed in. Input tokens come only at the end, with the usage.
 */
export function openAiChatReader(): (chunk: unknown) => ProviderEvent[] {
  let started = false
  return (chunk) => {
    const c = (chunk ?? {}) as ChatChunk
    const events: ProviderEvent[] = []
    if (!started) {
      started = true
      events.push({ type: 'start', ...(c.model !== undefined ? { model: c.model } : {}) })
    }
    const choice = c.choices?.[0]
    // Reasoning is billed as output, so its length counts toward a cancelled call's charge.
    if (choice?.delta?.reasoning_content)
      events.push({ type: 'reasoning', chars: choice.delta.reasoning_content.length })
    if (choice?.delta?.content) events.push({ type: 'text', text: choice.delta.content })
    if (c.usage || choice?.finish_reason) events.push(usageEvent(c.usage, choice?.finish_reason))
    return events
  }
}

function usageEvent(
  usage: ChatUsage | null | undefined,
  finishReason: string | null | undefined,
): ProviderEvent {
  return {
    type: 'usage',
    ...(usage?.prompt_tokens !== undefined ? { inputTokens: usage.prompt_tokens } : {}),
    ...(usage?.completion_tokens !== undefined ? { outputTokens: usage.completion_tokens } : {}),
    ...(finishReason ? { stopReason: finishReason } : {}),
  }
}

/** A non-streamed response: its text, model and counts. */
export function readOpenAiChatResponse(response: unknown): {
  text: string
  model: string
  stopReason: string | null
  inputTokens: number
  outputTokens: number
} {
  const r = (response ?? {}) as {
    model?: string
    choices?: { message?: { content?: string | null }; finish_reason?: string | null }[]
    usage?: ChatUsage
  }
  const choice = r.choices?.[0]
  return {
    text: choice?.message?.content ?? '',
    model: r.model ?? 'unknown',
    stopReason: choice?.finish_reason ?? null,
    inputTokens: r.usage?.prompt_tokens ?? 0,
    outputTokens: r.usage?.completion_tokens ?? 0,
  }
}
