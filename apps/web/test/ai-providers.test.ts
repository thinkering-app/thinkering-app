import { beforeEach, describe, expect, it } from 'vitest'
import { DEEPSEEK, getPromptTemplate } from '@thinkering/core'
import { PROMPT_INPUTS } from '@thinkering/core/prompt-inputs'
import { POST as aiPost } from '@/app/api/ai/route'
import { resetReplayCacheForTests } from '@/lib/server/auth'
import { APPROACH_BODY, registerDevice, setupDeps, signedRequest } from './helpers'

/**
 * The proxy with a provider other than Anthropic (docs/04 §Providers): the
 * same metering and the same stream to the app, from Chat Completions.
 */

beforeEach(() => resetReplayCacheForTests())

const DAY = '2026-09-15'

/** Chat Completions as SSE: one chunk per `data:` line, then `[DONE]`. */
function chatStream(chunks: unknown[]): Response {
  const text = [...chunks.map((c) => JSON.stringify(c)), '[DONE]']
    .map((d) => `data: ${d}\n\n`)
    .join('')
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } })
}

function onDeepSeek(answer: (init: RequestInit) => Response) {
  const sent: RequestInit[] = []
  const setup = setupDeps({
    provider: DEEPSEEK,
    providerKey: () => 'sk-test',
    fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(init!)
      return answer(init!)
    }) as typeof fetch,
  })
  return { ...setup, sent }
}

const streamed = JSON.stringify({ ...JSON.parse(APPROACH_BODY), stream: true })

describe('/api/ai on DeepSeek', () => {
  it('streams the answer in the proxy format and meters from the closing usage', async () => {
    const { store, sent } = onDeepSeek(() =>
      chatStream([
        { model: 'deepseek-v4-pro', choices: [{ delta: { reasoning_content: 'Hmm.' } }] },
        { model: 'deepseek-v4-pro', choices: [{ delta: { content: '{"ok":true}' } }] },
        {
          model: 'deepseek-v4-pro',
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 900, completion_tokens: 120 },
        },
      ]),
    )
    const creds = await registerDevice(store)
    const res = await aiPost(signedRequest('http://x/api/ai', creds, { body: streamed }))
    const text = await res.text()

    expect(text).toContain('event: message_start')
    expect(text).toContain('{"type":"text_delta","text":"{\\"ok\\":true}"}')
    expect(text).toContain('"input_tokens":900')
    expect(text).toContain('event: done')
    expect(text).not.toContain('Hmm.')
    expect(await store.getUsage(creds.deviceId, DAY)).toMatchObject({
      calls: 1,
      inputTokens: 900,
      outputTokens: 120,
    })
    const body = JSON.parse(String(sent[0]?.body)) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'deepseek-v4-pro', stream: true })
    expect(new Headers(sent[0]?.headers).get('authorization')).toBe('Bearer sk-test')
  })

  it('returns the hold when DeepSeek refuses the call', async () => {
    // 402 is DeepSeek's "insufficient balance": nothing ran, nothing to charge.
    const { store } = onDeepSeek(() => new Response('{}', { status: 402 }))
    const creds = await registerDevice(store)
    const res = await aiPost(signedRequest('http://x/api/ai', creds, { body: APPROACH_BODY }))

    expect(res.status).toBe(502)
    expect(await store.getUsage(creds.deviceId, DAY)).toMatchObject({ calls: 1, outputTokens: 0 })
  })

  it('refuses a kind that searches, before calling or charging anything', async () => {
    const { store, sent, logged } = onDeepSeek(() => chatStream([]))
    const creds = await registerDevice(store)
    const body = JSON.stringify({
      kind: 'resources.search',
      params: PROMPT_INPUTS['resources.search'],
    })
    const res = await aiPost(signedRequest('http://x/api/ai', creds, { body }))

    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toBe('search_unavailable')
    expect(sent).toHaveLength(0)
    expect(await store.getUsage(creds.deviceId, DAY)).toMatchObject({ calls: 0 })
    expect(logged.at(-1)).toMatchObject({ errorType: 'search:unsupported' })
    expect(getPromptTemplate('resources.search')?.tools?.webSearch).toBeDefined()
  })
})
