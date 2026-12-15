/** Shared plumbing for prompt:run / prompt:check (dev scripts, never CI — docs/10 Tier 5). */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Anthropic from '@anthropic-ai/sdk'
import { LANGUAGES, type Language } from '../src/language'
import { renderPrompt } from '../src/prompts/language'
import { getPromptTemplate } from '../src/prompts/registry'
import { anthropicMessagesBody, serverToolError } from '../src/providers/anthropic'
import { openAiChatBody, openAiChatReader } from '../src/providers/openai-chat'
import { SEARCH_DEADLINE_MS } from '../src/prompts/request'
import { DEFAULT_PROVIDER, modelFor, providerNamed, supportsKind } from '../src/providers/registry'
import { PROVIDER_IDS, type Provider } from '../src/providers/types'
import type { AnyPromptTemplate } from '../src/prompts/types'
import { SseParser } from '../src/streaming/sse'

export const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

export interface ScriptArgs {
  kind: string | undefined
  /** `--only <fixture>`: run one input fixture instead of all of them. */
  only: string | undefined
  /** `--lang <language>`: the content language to render in (docs/04 §Content language). */
  language: Language
  /** `--provider <id>`: who answers (docs/04 §Providers); Anthropic by default. */
  provider: Provider
  record: boolean
}

/** The value after `flag`, or undefined when the flag isn't there; exits when it has none. */
function flagValue(argv: string[], flag: string, example: string): string | undefined {
  const i = argv.indexOf(flag)
  if (i < 0) return undefined
  const value = argv[i + 1]
  if (!value || value.startsWith('--')) {
    console.error(`${flag} needs a value, e.g. ${flag} ${example}`)
    process.exit(1)
  }
  return value
}

export function parseScriptArgs(argv: string[]): ScriptArgs {
  const only = flagValue(argv, '--only', 'default')
  const lang = flagValue(argv, '--lang', 'zh-Hans') ?? 'en'
  const language = LANGUAGES.find((l) => l === lang)
  if (!language) {
    console.error(`unknown language "${lang}" — one of ${LANGUAGES.join(', ')}`)
    process.exit(1)
  }
  const name = flagValue(argv, '--provider', 'deepseek')
  const provider = providerNamed(name)
  if (!provider) {
    console.error(`unknown provider "${name}" — one of ${PROVIDER_IDS.join(', ')}`)
    process.exit(1)
  }
  const values = new Set(
    ['--only', '--lang', '--provider']
      .map((f) => argv.indexOf(f))
      .filter((i) => i >= 0)
      .map((i) => i + 1),
  )
  const positional = argv.filter((a, i) => !a.startsWith('--') && !values.has(i))
  return { kind: positional[0], only, language, provider, record: argv.includes('--record') }
}

export function requireTemplate(kind: string | undefined): AnyPromptTemplate {
  if (!kind) {
    console.error(
      'usage: pnpm prompt:run <kind> [--only <fixture>] [--record] [--lang <language>] [--provider <id>]  |  pnpm prompt:check <kind> [--only <fixture>] [--lang <language>] [--provider <id>]',
    )
    process.exit(1)
  }
  const template = getPromptTemplate(kind)
  if (!template) {
    console.error(`unknown or not-yet-implemented kind "${kind}"`)
    process.exit(1)
  }
  return template
}

/**
 * All input fixtures for a kind: `<kind>.json` (named `default`) plus
 * `<kind>.<variant>.json` (named `<variant>`) — the names recordings are filed
 * under in `fixtures/recorded/<kind>/`. `only` narrows it to one, so iterating
 * on a prompt costs one call instead of one per fixture.
 */
export function loadFixtures(kind: string, only?: string): { name: string; params: unknown }[] {
  const dir = join(pkgRoot, 'fixtures/prompt-inputs')
  const files = readdirSync(dir).filter(
    (f) => f === `${kind}.json` || (f.startsWith(`${kind}.`) && f.endsWith('.json')),
  )
  if (files.length === 0) {
    console.error(`no input fixture for ${kind} in fixtures/prompt-inputs/`)
    process.exit(1)
  }
  const fixtures = files.sort().map((f) => ({
    name: f === `${kind}.json` ? 'default' : f.slice(kind.length + 1).replace(/\.json$/, ''),
    file: f,
  }))
  const chosen = only ? fixtures.filter((f) => f.name === only) : fixtures
  if (chosen.length === 0) {
    console.error(
      `no fixture "${only}" for ${kind}; have: ${fixtures.map((f) => f.name).join(', ')}`,
    )
    process.exit(1)
  }
  return chosen.map(({ name, file }) => ({
    name,
    params: JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown,
  }))
}

export interface LiveResult {
  text: string
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
  }
  latencyMs: number
  model: string
  /**
   * Why the run was cut short, as the app would cut it: a failed search or the
   * search deadline (docs/04 §Usage metering). Text and usage are then empty.
   */
  stopped?: string
}

export async function runLive(
  template: AnyPromptTemplate,
  params: unknown,
  language: Language = 'en',
  provider: Provider = DEFAULT_PROVIDER,
): Promise<LiveResult> {
  if (!supportsKind(template, provider)) {
    console.error(`${template.kind} searches the web, which ${provider.id} can't do here.`)
    process.exit(1)
  }
  if (provider.protocol === 'openai-chat')
    return runOpenAiChat(template, params, language, provider)
  const parsed = template.paramsSchema.parse(params)
  const rendered = renderPrompt(template, parsed, language)
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('No ANTHROPIC_API_KEY: put it in apps/web/.env or export it.')
    process.exit(1)
  }
  const client = new Anthropic()
  const started = Date.now()

  const stream = client.messages.stream({
    // Exactly the body the proxy sends, so a live run is the app's call.
    ...(anthropicMessagesBody(template, rendered) as Anthropic.MessageStreamParams),
  })

  stream.on('text', (delta) => process.stderr.write(delta))

  // The app's two stops on a searching call, so a check can't run away either.
  let stopped: string | undefined
  const stop = (reason: string) => {
    stopped ??= reason
    stream.abort()
  }
  stream.on('streamEvent', (event) => {
    if (event.type !== 'content_block_start') return
    const code = serverToolError(event.content_block)
    if (code !== undefined) stop(`search failed: ${code}`)
  })
  const timer = template.tools?.webSearch
    ? setTimeout(() => stop(`search deadline (${SEARCH_DEADLINE_MS / 1000}s)`), SEARCH_DEADLINE_MS)
    : undefined

  let message: Anthropic.Message
  try {
    message = await stream.finalMessage()
  } catch (e) {
    if (stopped === undefined) throw e
    process.stderr.write(`\n[stopped: ${stopped}]\n`)
    return {
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      latencyMs: Date.now() - started,
      model: modelFor(template),
      stopped,
    }
  } finally {
    clearTimeout(timer)
  }
  process.stderr.write('\n')

  const text = message.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
  return {
    text,
    usage: {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
    },
    latencyMs: Date.now() - started,
    model: message.model,
  }
}

/**
 * A live Chat Completions call, streamed the way the proxy streams it, with
 * the provider's own usage kept for the cache-hit count.
 */
async function runOpenAiChat(
  template: AnyPromptTemplate,
  params: unknown,
  language: Language,
  provider: Provider,
): Promise<LiveResult> {
  const rendered = renderPrompt(template, template.paramsSchema.parse(params), language)
  const apiKey = process.env[provider.apiKeyEnv]
  if (!apiKey) {
    console.error(`No ${provider.apiKeyEnv}: put it in apps/web/.env or export it.`)
    process.exit(1)
  }
  const started = Date.now()
  const res = await fetch(provider.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(openAiChatBody(template, rendered, provider, { stream: true })),
  })
  if (!res.ok || !res.body) {
    console.error(`${provider.id} answered ${res.status}: ${await res.text()}`)
    process.exit(1)
  }
  const read = openAiChatReader()
  const parser = new SseParser()
  const decoder = new TextDecoder()
  let text = ''
  let model = modelFor(template, provider)
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  for await (const bytes of res.body) {
    for (const event of parser.push(decoder.decode(bytes, { stream: true }))) {
      if (event.data === '[DONE]') continue
      const chunk = JSON.parse(event.data) as { usage?: { prompt_cache_hit_tokens?: number } }
      cacheReadTokens = chunk.usage?.prompt_cache_hit_tokens ?? cacheReadTokens
      for (const e of read(chunk)) {
        if (e.type === 'start') model = e.model ?? model
        else if (e.type === 'text') {
          text += e.text
          process.stderr.write(e.text)
        } else if (e.type === 'usage') {
          inputTokens = e.inputTokens ?? inputTokens
          outputTokens = e.outputTokens ?? outputTokens
        }
      }
    }
  }
  process.stderr.write('\n')
  return {
    text,
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 },
    latencyMs: Date.now() - started,
    model,
  }
}
