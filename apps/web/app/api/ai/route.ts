import { z } from 'zod'
import {
  getPromptTemplate,
  LANGUAGES,
  modelFor,
  renderPrompt,
  supportsKind,
  SEARCH_DEADLINE_MS,
  sseFrame,
  toWireEvent,
  WIRE_DONE,
  WIRE_ERROR,
  withRepairTurn,
} from '@thinkering/core'
import { verifyDeviceAuth } from '@/lib/server/auth'
import { getDeps } from '@/lib/server/deps'
import { modelClientFor } from '@/lib/server/model-client'
import {
  budgetHeaders,
  checkBudget,
  nextUtcMidnight,
  REPAIR_COUNTER,
  reverseDelta,
  utcDayOf,
  withoutDelta,
} from '@/lib/server/metering'
import { alertOnSpend } from '@/lib/server/spend-alert'
import type { UsageDelta } from '@/lib/server/store'

/**
 * The AI proxy (docs/02 §AI access, docs/04). The client sends {kind, params},
 * never raw prompts — the server renders the same packages/core template, calls
 * the provider, and streams the answer back in the proxy's own format
 * (packages/core/src/streaming/wire.ts). Prompt and response bodies are never
 * logged.
 */

export const maxDuration = 300

/** Generous: English runs near 4 characters a token, and JSON escaping adds a little. */
const MAX_CHARS_PER_TOKEN = 6

/**
 * Refused before it is hashed or parsed. Params are bounded field by field
 * (packages/core/src/limits.ts), but lists aren't, and a learner with every
 * resource they've saved in the context sends a few hundred KB at most.
 */
export const MAX_BODY_CHARS = 1_000_000

/**
 * Charging a cancelled stream (docs/04 §Usage metering). The real output count
 * arrives only in `message_delta`, at the end, so a call the client walked away
 * from has to be charged from what actually reached us. Deliberately low —
 * overestimating tokens is the safe direction, and either way it beats the
 * reservation, which runs several times a finished call.
 */
const CHARS_PER_OUTPUT_TOKEN = 3

/**
 * Wire code for a generation whose web search failed, matched by name in the
 * mobile client (`apps/mobile/src/ai/client.ts`). Distinct from
 * `upstream_error` because the client must not retry it.
 */
const SEARCH_UNAVAILABLE = 'search_unavailable'

/** Named so `settle` records it as its own error type rather than a generic one. */
function toolFailure(code: string): Error {
  const error = new Error(`server tool failed: ${code}`)
  error.name = `search:${code}`
  return error
}

const bodySchema = z.object({
  // Bounded because an unknown kind gets logged: every real kind is well under
  // this, and it keeps a client from writing arbitrary length into our logs.
  kind: z.string().min(1).max(64),
  params: z.unknown(),
  stream: z.boolean().optional().default(true),
  /**
   * The language to write in (docs/04 §Content language). Builds before it
   * send none, and one this server doesn't know yet — an app that shipped a
   * language ahead of the server — gets English rather than a failed call.
   */
  language: z.enum(LANGUAGES).catch('en'),
  /** One repair round-trip (docs/04 §Failure handling): the client sends back
   * the invalid output + validation errors; we append them as extra turns. */
  repair: z
    .object({
      previousText: z.string().max(100_000),
      issues: z.array(z.string().max(500)).min(1).max(20),
    })
    .optional(),
})

export async function POST(req: Request): Promise<Response> {
  const deps = getDeps()
  const { store, now, logAiCall } = deps

  const bodyText = await req.text()
  if (bodyText.length > MAX_BODY_CHARS) {
    return Response.json({ error: 'too_large' }, { status: 413 })
  }
  const auth = await verifyDeviceAuth(req, bodyText, store, now())
  if (!auth.ok) return Response.json({ error: auth.message }, { status: auth.status })

  // Client-supplied and unsigned, so it's a diagnostic rather than a claim:
  // nothing branches on it. Builds older than the header report 'unknown'.
  const appVersion = (req.headers.get('x-app-version') ?? 'unknown').slice(0, 32)

  let json: unknown
  try {
    json = JSON.parse(bodyText)
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 })
  }
  const body = bodySchema.safeParse(json)
  if (!body.success) {
    return Response.json({ error: 'invalid_request', issues: body.error.issues }, { status: 400 })
  }

  const template = getPromptTemplate(body.data.kind)
  if (!template) {
    // Logged because it is otherwise invisible: this returns before the
    // reservation, so a kind we've dropped leaves no row in device_usage and
    // an install too old to know better fails with nothing to debug from
    // (docs/04 §Retired kinds). The kind is client-supplied — bounded by
    // `bodySchema` above, and JSON-encoded by `logAiCall`, so it stays one
    // field rather than becoming a log line of its own.
    logAiCall({
      kind: body.data.kind,
      model: 'none',
      status: 'error',
      errorType: 'unknown_kind',
      appVersion,
    })
    return Response.json({ error: 'unknown_kind' }, { status: 400 })
  }

  // The text being repaired is the model's own earlier output, so it can't be
  // longer than a response of this kind; anything past that isn't a repair.
  if (
    body.data.repair &&
    body.data.repair.previousText.length > template.maxTokens * MAX_CHARS_PER_TOKEN
  ) {
    return Response.json({ error: 'invalid_request' }, { status: 400 })
  }

  // A kind the provider can't run — one that searches, where it can't — is
  // refused before anything is reserved or rendered. Builds that predate the
  // check read `search_unavailable` as the search failing, which it would.
  if (!supportsKind(template, deps.provider)) {
    logAiCall({
      kind: template.kind,
      model: 'none',
      status: 'error',
      errorType: 'search:unsupported',
      appVersion,
    })
    return Response.json({ error: SEARCH_UNAVAILABLE }, { status: 502 })
  }

  const params = template.paramsSchema.safeParse(body.data.params)
  if (!params.success) {
    return Response.json({ error: 'invalid_params', issues: params.error.issues }, { status: 400 })
  }

  const rendered = withRepairTurn(
    renderPrompt(template, params.data, body.data.language),
    body.data.repair,
  )
  const client = modelClientFor(deps)
  const model = modelFor(template, client.provider)

  // Reserve before calling: the call is counted and its most expensive outcome
  // held against the budget up front, so parallel requests see each other.
  // Settling afterwards swaps the held output for the real count.
  const day = utcDayOf(now())
  const reservedOutput = template.maxTokens
  const reservation: UsageDelta = {
    counters: body.data.repair ? [template.kind, REPAIR_COUNTER] : [template.kind],
    calls: 1,
    inputTokens: 0,
    outputTokens: reservedOutput,
  }
  const before = withoutDelta(await store.addUsage(auth.deviceId, day, reservation), reservation)
  const headers = budgetHeaders(before.device, now(), before.bonusWeighted)
  const decision = checkBudget(template.kind, before.device, {
    repair: body.data.repair !== undefined,
    total: before.total,
    bonusWeighted: before.bonusWeighted,
  })
  if (!decision.allowed) {
    await store.addUsage(auth.deviceId, day, reverseDelta(reservation))
    if (decision.reason === 'service_limit_reached') await alertOnSpend(day, before.total)
    return Response.json(
      { error: decision.reason, resetAt: nextUtcMidnight(now()) },
      { status: 429, headers },
    )
  }

  const searches = template.tools?.webSearch !== undefined
  /** Stops a searching call at `SEARCH_DEADLINE_MS`; cleared when the call settles. */
  const deadline = new AbortController()
  let timedOut = false
  const deadlineTimer = searches
    ? setTimeout(() => {
        timedOut = true
        deadline.abort()
      }, SEARCH_DEADLINE_MS)
    : undefined
  /**
   * Transports retry 429s and 5xxs by default. On a kind that searches the web
   * that turns one rate-limited call into three, each running its own searches
   * and each billed — and the thing being rate limited is usually the search,
   * so the retries fail the same way. These kinds surface the failure instead
   * (docs/04 §Usage metering).
   */
  const callOptions = searches ? { noRetries: true, signal: deadline.signal } : {}

  const started = now()
  let settled = false
  /**
   * Records the call once, whichever way it ends. `outputTokens` undefined
   * means we never got a real count: `fallback` is then the charge, defaulting
   * to the reservation because the model may have generated tokens we lost.
   */
  const settle = async (
    inputTokens: number,
    outputTokens: number | undefined,
    status: 'ok' | 'error',
    opts: { fallback?: number; error?: unknown } = {},
  ) => {
    if (settled) return
    settled = true
    clearTimeout(deadlineTimer)
    const charged = outputTokens ?? opts.fallback ?? reservedOutput
    logAiCall({
      kind: template.kind,
      model,
      status,
      inputTokens,
      outputTokens: charged,
      latencyMs: now() - started,
      appVersion,
      ...(opts.error ? { errorType: (opts.error as Error).name } : {}),
    })
    try {
      const after = await store.addUsage(auth.deviceId, day, {
        counters: [],
        calls: 0,
        inputTokens,
        outputTokens: charged - reservedOutput,
      })
      await alertOnSpend(day, after.total)
    } catch (err) {
      // The reservation stays: overcharging one call beats failing the response.
      logAiCall({
        kind: template.kind,
        model,
        status: 'error',
        errorType: `settle:${(err as Error).name}`,
        appVersion,
      })
    }
  }

  try {
    if (!body.data.stream) {
      const result = await client.complete(template, rendered, callOptions)
      if (result.toolError !== undefined) {
        await settle(result.inputTokens, result.outputTokens, 'error', {
          error: toolFailure(result.toolError),
        })
        return Response.json({ error: SEARCH_UNAVAILABLE }, { status: 502, headers })
      }
      await settle(result.inputTokens, result.outputTokens, 'ok')
      return Response.json(
        {
          text: result.text,
          model: result.model,
          stopReason: result.stopReason,
          usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
        },
        { headers },
      )
    }

    // The provider's events, sent on as the proxy's own stream (wire.ts).
    const stream = await client.stream(template, rendered, callOptions)
    const encoder = new TextEncoder()
    let inputTokens = 0
    let outputTokens: number | undefined
    /** The first failed server tool of the turn, if the search broke. */
    let toolError: string | undefined
    /** Characters of billable output seen so far — what a cancelled call is charged on. */
    let streamedChars = 0
    /** Set by `cancel`: the client stopped reading, so we stopped the stream. */
    let clientGone = false
    const streamedOutput = () =>
      Math.min(reservedOutput, Math.ceil(streamedChars / CHARS_PER_OUTPUT_TOKEN))
    const readable = new ReadableStream<Uint8Array>({
      async start(controller) {
        // After the client disconnects the controller refuses writes; the
        // settle below still has to run.
        const send = (event: string, data: unknown) => {
          try {
            controller.enqueue(encoder.encode(sseFrame(event, data)))
          } catch {
            // Closed by the client.
          }
        }
        /** Set if the stream threw rather than ending. */
        let broke: unknown
        try {
          for await (const event of stream) {
            if (event.type === 'start') {
              inputTokens = event.inputTokens ?? inputTokens
            } else if (event.type === 'usage') {
              // Some providers count input only at the end.
              inputTokens = event.inputTokens ?? inputTokens
              outputTokens = event.outputTokens ?? outputTokens
            } else if (event.type === 'text') {
              streamedChars += event.text.length
            } else if (event.type === 'reasoning') {
              // Thinking is billed as output, so it counts too.
              streamedChars += event.chars
            } else if (event.type === 'tool_error') {
              toolError ??= event.code
            }
            const wire = toWireEvent(event)
            if (wire) send(wire.event, wire.data)
            // The first failed search ends the call. Left to finish, the model
            // searches again into the same error until the server stops it,
            // and the answer is refused as search_unavailable all the same.
            // Leaving the loop aborts the request.
            if (toolError !== undefined) break
          }
        } catch (e) {
          broke = e
        }
        // A stream we stopped ourselves may end quietly (a transport may
        // swallow its own abort) or throw, so the reason is read from the flags, not from
        // how the loop ended. Each of those is charged what streamed: we
        // stopped the generation, so there is nothing more to pay for.
        if (toolError !== undefined || timedOut) {
          await settle(inputTokens, outputTokens, 'error', {
            error: toolFailure(toolError ?? 'deadline'),
            fallback: streamedOutput(),
          })
          send(WIRE_ERROR, { message: SEARCH_UNAVAILABLE })
        } else if (clientGone) {
          await settle(inputTokens, outputTokens, 'error', {
            error: broke ?? new Error('client disconnected'),
            fallback: streamedOutput(),
          })
        } else if (broke !== undefined) {
          // A stream that broke under us keeps the reservation, since a
          // response the provider billed for may have been lost (docs/04).
          await settle(inputTokens, outputTokens, 'error', { error: broke })
          send(WIRE_ERROR, { message: 'upstream_error' })
        } else {
          send(WIRE_DONE, {})
          await settle(inputTokens, outputTokens, 'ok')
        }
        try {
          controller.close()
        } catch {
          // Already closed by the client.
        }
      },
      // The client went away: stop the generation it will never read. The loop
      // above then ends and settles, charging what had streamed by now. This
      // runs before the abort it causes, so the flag is always set in time.
      cancel() {
        clientGone = true
        stream.abort()
      },
    })
    return new Response(readable, {
      headers: {
        ...headers,
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    })
  } catch (e) {
    // The provider answered with an error status (rejected, rate limited,
    // overloaded): nothing ran, so the held output is returned; the call still
    // counts. A connection error or timeout may have lost a response the
    // provider did bill for, so there the hold stands.
    // A search stopped at its deadline before it answered keeps the hold too.
    const rejected = client.isRejection(e)
    await settle(0, rejected ? 0 : undefined, 'error', {
      error: timedOut ? toolFailure('deadline') : e,
    })
    return Response.json(
      { error: timedOut ? SEARCH_UNAVAILABLE : 'upstream_error' },
      { status: 502, headers },
    )
  }
}
