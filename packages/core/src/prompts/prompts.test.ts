import { describe, expect, it } from 'vitest'
import { PROMPT_INPUTS, renderPromptFixture } from './inputs'
import { languageInstructions } from './language'
import { SHARED_PREAMBLE } from './preamble'
import { getPromptTemplate, PROMPTS, type ImplementedKind } from './registry'
import { modelRequestFields } from './request'
import { DEEPSEEK } from '../providers/openai-chat'
import { modelFor } from '../providers/registry'

const kinds = Object.keys(PROMPTS) as ImplementedKind[]

/** The template's own render, with no language block: what English must equal. */
function templateRender(kind: ImplementedKind) {
  const template = PROMPTS[kind]
  return template.render(template.paramsSchema.parse(PROMPT_INPUTS[kind]) as never)
}

describe('prompt templates', () => {
  // Prompts are the artifact, so string snapshots are correct here — the diff
  // is the review (docs/10 Tier 1). Bump the template version when one changes.
  it.each(kinds)('%s renders stably (snapshot)', (kind) => {
    expect(renderPromptFixture(kind)).toMatchSnapshot()
  })

  // The prompt snapshot carries none of this, so a changed model, token
  // limit, thinking effort or search budget used to land invisibly in a
  // review (docs/04 §Thinking, §Latency & cost).
  it.each(kinds)('%s sends stable request fields (snapshot)', (kind) => {
    expect(modelRequestFields(getPromptTemplate(kind)!)).toMatchSnapshot()
  })

  it.each(kinds)('%s sends stable request fields to DeepSeek (snapshot)', (kind) => {
    expect(modelRequestFields(getPromptTemplate(kind)!, DEEPSEEK)).toMatchSnapshot()
  })

  // JSON mode, on for every kind with an `openai-chat` provider, refuses a
  // prompt that never says "json".
  it.each(kinds)('%s asks for JSON in so many words', (kind) => {
    expect(JSON.stringify(renderPromptFixture(kind))).toMatch(/json/i)
  })

  it.each(kinds)('%s: cache breakpoint sits after the shared preamble', (kind) => {
    const rendered = renderPromptFixture(kind)
    // A moved breakpoint silently doubles cost: block 0 must be the preamble,
    // byte-identical across kinds, and cache-marked.
    expect(rendered.system[0]?.text).toBe(SHARED_PREAMBLE)
    expect(rendered.system[0]?.cache).toBe(true)
    // Volatile content only in messages, never in system.
    expect(rendered.messages.length).toBeGreaterThan(0)
    expect(rendered.messages[0]?.role).toBe('user')
  })

  it.each(kinds)('%s: rendering twice is byte-identical (cache safety)', (kind) => {
    expect(JSON.stringify(renderPromptFixture(kind))).toBe(
      JSON.stringify(renderPromptFixture(kind)),
    )
  })

  it('every template has a version, a tier with a model, and sane limits', () => {
    for (const kind of kinds) {
      const t = PROMPTS[kind]
      expect(t.kind).toBe(kind)
      expect(t.version).toBeGreaterThanOrEqual(1)
      expect(modelFor(t)).toBeTruthy()
      expect(t.maxTokens).toBeGreaterThan(0)
      // Sonnet 5, the strong tier, rejects sampling params: temperature is fast-only.
      if (t.tier === 'strong') expect(t.temperature).toBeUndefined()
      // Sonnet 5 thinks unless told otherwise, inside maxTokens: every strong
      // kind states its effort (docs/04 §Thinking); Haiku 4.5 takes none.
      if (t.tier === 'strong') expect(t.effort, `${kind} needs an effort`).toBeDefined()
      else expect(t.effort).toBeUndefined()
    }
  })
})

describe('content language (docs/04 §Content language)', () => {
  it.each(kinds)('%s: English renders exactly as the template does', (kind) => {
    expect(renderPromptFixture(kind, 'en')).toEqual(templateRender(kind))
  })

  it.each(kinds)('%s: another language adds one uncached block after the cached prefix', (kind) => {
    const english = templateRender(kind)
    for (const language of ['zh-Hans'] as const) {
      const rendered = renderPromptFixture(kind, language)
      // The cached blocks and the messages are untouched, so the cache is shared.
      expect(rendered.system.slice(0, -1)).toEqual(english.system)
      expect(rendered.messages).toEqual(english.messages)
      expect(rendered.system.at(-1)).toEqual({ text: languageInstructions(language, kind) })
    }
  })

  // The block is the prompt change, so its text is snapshotted like a prompt.
  it.each([
    ['zh-Hans', 'activity.generate'],
    ['zh-Hans', 'resources.search'],
    ['zh-Hans', 'intake.path'],
  ] as const)('%s block for %s (snapshot)', (language, kind) => {
    expect(languageInstructions(language, kind)).toMatchSnapshot()
  })
})
