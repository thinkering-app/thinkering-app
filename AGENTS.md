# AGENTS.md — guidance for agent sessions

thinkering is a local-first mobile learning app for adults. This is a production codebase intended for long-term maintenance and open-source collaboration — favor boring, well-factored solutions over clever ones.

This file is read by Codex directly and by Claude Code through `CLAUDE.md`. Edit this one.

## Start here

1. Read `docs/00-overview.md` for vocabulary and the decisions (D1–D22). Use the canonical vocabulary (Interest, Goal, Activity, Section, Library item, "Put to use") in code and copy.
2. Your task is a GitHub issue (`gh issue view <n>`) or the prompt you were given.
3. The doc for the area you're touching is authoritative. If you must deviate, update the doc in the same PR and say why.

| Area                                        | Doc  |
| ------------------------------------------- | ---- |
| What a screen or flow does                  | `01` |
| Stack, platforms, sync, AI access, security | `02` |
| Tables and invariants                       | `03` |
| Model calls, prompts, metering              | `04` |
| The Activity Document and its blocks        | `05` |
| Library items                               | `06` |
| Tokens, components, voice                   | `07` |
| Analytics, privacy, what leaves the device  | `08` |
| Tests                                       | `10` |

Code comments cite docs by section — `docs/01 §3`, `docs/04 §Usage metering`, `docs/10 Tier 6`. Don't rename or renumber a cited heading without updating what cites it (`git grep`).

## Repo map

- `apps/mobile` — Expo app (expo-router, TypeScript strict, NativeWind). Routes in `src/app`, shared components in `src/components`, the activity player in `src/features`, the AI client and mode settings in `src/ai`, tokens in `src/theme/tokens.ts`.
- `apps/web` — Next.js landing page, the `/api` routes (AI proxy, device auth, metering, feedback), and the password-gated reference pages at `/internal` (prompts, activity library — `docs/02` §Internal pages). Server code in `lib/server`, Supabase schema in `supabase/schema.sql`.
- `packages/core` — pure TS, no React: domain types, Zod schemas (`src/schemas`), prompt templates (`src/prompts`), scheduler (`src/scheduler`), library definitions (`src/library`). Recorded and malformed model output in `fixtures/`.
- `packages/db` — Drizzle schema (`src/schema.ts`), migrations, repositories (`src/repos`), export and sync (`src/backup`).
- `packages/config` — shared Tailwind preset (the design tokens), tsconfig, eslint.

## Hard rules

- **Local-first**: user learning data is written to local SQLite only. Nothing user-generated leaves the device except (a) LLM calls through the proxy, (b) opt-in Supabase backup, (c) anonymous PostHog events per the schema in `docs/08` (on by default, off with one toggle), (d) explicitly user-shared activity reports (`docs/08`).
- **No secrets in the client.** The Anthropic key lives only in `apps/web` API routes. The only client-side key is a user's own BYO Anthropic key in SecureStore.
- **All LLM output crosses a Zod boundary.** Never render or store unvalidated model output. Schemas live in `packages/core`.
- **Prompts are code.** Every prompt is a versioned template in `packages/core/src/prompts` with a `kind` id; every call is logged to the local `llm_calls` table so the AI Inspector can show it. No inline ad-hoc prompts.
- **Minimal user-facing text.** No excessive helper paragraphs, no onboarding tooltips, no exclamation-mark cheerleading. If a screen needs explaining, consider redesigning the screen. Copy is sentence case, short, warm but plain.
- **Deterministic scheduling.** Which activities appear on Today is decided by plain code in `packages/core/src/scheduler`, from what's in the database: the same data on the same day always gives the same Today. The model writes activities; it never picks them. For the same reason, code in `packages/core` receives the time and new IDs (`now()`, `newId()`) instead of calling `Date.now()` or `Math.random()` — lint blocks both — so a test can fix the clock.

## Commands

| Command                                                          | What it's for                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm verify`                                                    | The gate: formatting + typecheck + lint + tests (vitest in core, db, web; jest in mobile). Offline, under a minute. Run before calling work done.                                                                                                                                                          |
| `pnpm --filter @thinkering/core test src/scheduler`              | The inner loop — run only what you're changing. Every package has `test:watch`.                                                                                                                                                                                                                            |
| `pnpm --filter @thinkering/mobile test blocks`                   | Mobile's jest tests, filtered.                                                                                                                                                                                                                                                                             |
| `pnpm --filter @thinkering/core test:cov`                        | Coverage by hand. It's off locally and enforced in CI.                                                                                                                                                                                                                                                     |
| `pnpm --filter @thinkering/db generate`                          | Generate a migration from `src/schema.ts`.                                                                                                                                                                                                                                                                 |
| `pnpm --filter @thinkering/db snapshot`                          | Dump `fixtures/db/v<N>.sql` after adding a migration.                                                                                                                                                                                                                                                      |
| `pnpm prompt:check <kind>` / `pnpm prompt:run <kind> [--record]` | **Live model calls.** They read `ANTHROPIC_API_KEY` from `apps/web/.env` (or your shell) and cost money. Ask before running them. Each runs every input fixture for the kind; `--only <fixture>` runs one; `--provider deepseek` runs against another provider (`DEEPSEEK_API_KEY`; `docs/04` §Providers). |
| `pnpm format`                                                    | Prettier, over the whole repo. `main` is formatted, so this only ever touches what you changed; if it touches more, you're on a stale branch — rebase.                                                                                                                                                     |

`--filter <package>` runs a script in one workspace package instead of all of them. The names are in each `package.json`: `@thinkering/core`, `@thinkering/db`, `@thinkering/mobile`, `@thinkering/web`. Words after the script name go to the test runner, which treats them as a file filter.

Don't run `pnpm e2e` while iterating. The Maestro flows are a pre-release check (`docs/10` Tier 6) that take minutes and cover no screen layout. Run them only when the task is a release or the change is to `.maestro` itself.

## Running the app

- Use the Conductor run buttons or the scripts behind them (`.conductor/README.md`). `run-ios.sh` runs the simulator with hot reload; its output is Metro's — bundling errors and the app's logs. `run-web.sh` serves the static web export: no hot reload (the Expo dev server can't serve this app on web), so restart it after a change, and the app's logs are in the browser's devtools console.
- Dev builds and the run scripts use **fixture AI mode**: recorded responses, no key, no tokens. Pass `AI_MODE=proxy` (the `-proxy` run buttons) for real generations.
- To set up data: Me → Settings → Developer loads the fixture interest, clears everything, or starts over with only the fixture interest. On the simulator, run `pnpm seed:sim` (add the fixture interest), `pnpm seed:sim --fresh` (clear, then add it) or `pnpm reset:sim` (empty). On web, open `/dev/reset` or `/dev/reset?seed=1`.
- Drive the simulator with semantic selectors: a known `testID` or stable visible text. When a selector is unknown or fails, `pnpm ui:tree` prints the accessibility tree; a connected Maestro MCP session has `inspect_screen` and `take_screenshot`. Add a `testID` only when a committed flow needs one. Never commit coordinate taps.

## Making changes

**Database.** Edit `packages/db/src/schema.ts`, run `generate`, then `snapshot`, and commit the SQL, the `meta/` files, `migrations.js` and the new snapshot together. Migrations are additive-first; a test fails on any drop, rename or retype that isn't in its commented allowlist. Never edit an applied migration. Every synced table carries `updated_at` and `deleted_at`: soft-delete, never hard-delete synced rows. IDs are UUIDv7 generated client-side. Timestamps are epoch ms UTC, and day boundaries use the device's local timezone.

**Prompts.** One template per kind in `packages/core/src/prompts/kinds/`, registered in `registry.ts`. Request fields (model, limits, thinking, tools) come only from `modelRequestFields` — never build them at a call site. A strong-tier kind states its `effort` and leaves `maxTokens` room for thinking plus output (`docs/04` §Thinking). On any change:

- Bump the template's `version`.
- Review the prompt snapshot diff and update it with vitest `-u`. The diff is the review: it shows exactly what the model will now be sent.
- Run `pnpm prompt:check <kind>`, then run the app in proxy mode, trigger that kind, and read each call's prompt, response, tokens and cost in Me → Settings → Developer → AI Inspector. Quality judgment stays human.
- Save what the live scripts print. The response streams to stderr and stdout carries only the PASS/FAIL line, so send stderr to a file — `pnpm prompt:check <kind> --only <fixture> 2> .context/<fixture>.txt` (in Conductor `.context/` is the workspace's uncommitted scratch folder; any untracked path works elsewhere) — and never cut it with `| tail`. A run you didn't keep has to be paid for again.
- Write the Inspector verdict — what you checked, what's good, what's still off — in the PR description.

Re-record `fixtures/recorded/<kind>` only deliberately. A new kind needs a recording, added to `src/fixtures/recorded.ts`, which also enrolls it in the malformed-output checks (`src/fixtures/recorded.test.ts`).

**UI.** Match the existing patterns in `apps/mobile/src/components` before adding a component. Design tokens only — no hardcoded colors or font sizes.

**TypeScript.** Strict everywhere; no `any` at module boundaries.

## Testing

The full strategy is in `docs/10-testing.md`; read it before writing tests.

- Effort concentrates in `packages/core` and `packages/db`: the scheduler, schemas, prompt assembly and the migration chain are where bugs are expensive or unfixable.
- UI gets one behavioral test per activity block type and nothing else — no screen snapshots, no styling assertions.
- The LLM boundary is tested with recorded fixtures, never live calls.
- Don't over-produce tests. Skip tests that restate a schema, assert a mock was called, or re-cover a branch that's already covered.

## Done means

- `pnpm verify` passes.
- Docs that reality has drifted from are updated in the same PR.
- A change a learner would notice has a line under `## Unreleased` in `CHANGELOG.md`, in the product's plain voice. Refactors, tests and docs don't (`RELEASING.md`).
- A prompt change has its Inspector verdict in the PR description.
- The PR closes its issue (`Closes #12`).

## Commits and pull requests

Commit messages use `type(scope): summary`, imperative and lowercase — e.g. `fix(db): keep tombstones out of history`. Types: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`. Scopes: `mobile`, `web`, `core`, `db`, `config`, `ci`. Drop the scope when a change spans several.

### Rebasing a branch that predates the formatting commit

`main` was formatted in one commit (`style: format the repo with prettier`, listed in `.git-blame-ignore-revs`). A branch that started before it conflicts with that commit in a handful of files. Rebase in two steps, so the real conflicts and the mechanical ones stay apart:

```sh
git fetch origin
fmt=$(git log -1 --format=%H --grep '^style: format the repo' origin/main)
git rebase --onto "$fmt^" "$(git merge-base HEAD origin/main)"  # content only: the conflicts you'd have had anyway
git rebase --onto origin/main "$fmt^"                           # the formatting commit
#   on conflict, keep your side: git checkout --theirs -- <file> && git add <file>
pnpm format                                                     # then re-format what you kept
```

Nothing is lost keeping your own side in the second step: the other side of those conflicts is only line wrapping. Delete this section once the branches that predate the commit have landed.
