import Anthropic from '@anthropic-ai/sdk'
import { providerNamed, type Provider } from '@thinkering/core'
import { deleteSupabaseAccount, type DeleteAccountResult } from './account'
import { MemoryStore, type MeteringStore } from './store'
import { SupabaseStore } from './supabase-store'

/**
 * Server dependencies with test injection. Production wiring comes from env:
 * AI_PROVIDER (who answers /api/ai; Anthropic when unset) and that provider's
 * key — ANTHROPIC_API_KEY or DEEPSEEK_API_KEY — SUPABASE_URL + SUPABASE_SECRET_KEY
 * (metering; falls back to per-instance memory in dev), RESEND_API_KEY
 * (feedback).
 */

export interface ServerDeps {
  store: MeteringStore
  /** Who answers /api/ai (docs/04 §Providers). */
  provider: Provider
  /** The provider's key, read when a call is made. */
  providerKey: () => string | undefined
  /** The SDK client, when the provider is Anthropic. */
  anthropic: () => Anthropic
  now: () => number
  fetch: typeof fetch
  /** Deletes the backup account an access token belongs to (docs/08). */
  deleteAccount: (accessToken: string) => Promise<DeleteAccountResult>
  /** Aggregate observability only — never receives prompt or response bodies. */
  logAiCall: (entry: {
    kind: string
    model: string
    status: 'ok' | 'error'
    inputTokens?: number
    outputTokens?: number
    latencyMs?: number
    errorType?: string
    /**
     * Which build made the call (`x-app-version`), 'unknown' from one too old
     * to send it. The lowest version still appearing is what says whether a
     * retired kind can be deleted (docs/04 §Retired kinds).
     */
    appVersion?: string
  }) => void
}

let deps: ServerDeps | undefined

function defaultDeps(): ServerDeps {
  const url = process.env.SUPABASE_URL
  const secretKey = process.env.SUPABASE_SECRET_KEY
  const provider = providerNamed(process.env.AI_PROVIDER)
  // Refused at the first request rather than quietly answered by a provider
  // nobody chose.
  if (!provider) throw new Error(`AI_PROVIDER "${process.env.AI_PROVIDER}" is not a provider`)
  return {
    store: url && secretKey ? new SupabaseStore(url, secretKey) : new MemoryStore(),
    provider,
    providerKey: () => process.env[provider.apiKeyEnv],
    anthropic: () => new Anthropic(),
    now: () => Date.now(),
    fetch: (...args) => fetch(...args),
    deleteAccount: (accessToken) => deleteSupabaseAccount(url, secretKey, accessToken),
    logAiCall: (entry) => console.log(JSON.stringify({ at: 'ai', ...entry })),
  }
}

export function getDeps(): ServerDeps {
  deps ??= defaultDeps()
  return deps
}

export function setDepsForTests(overrides: Partial<ServerDeps>): void {
  deps = { ...defaultDeps(), ...overrides }
}

export function resetDeps(): void {
  deps = undefined
}
