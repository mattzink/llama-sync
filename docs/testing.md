# Testing

This document covers every test layer of `llama-sync` and how to execute
it:

1. **[Unit tests](#1-unit-tests-vitest)** — offline Vitest suites over
   the pure core.
2. **[Static checks & CI](#2-static-checks--ci)** — typecheck and what
   CI runs on push.
3. **[Live verification](#3-live-verification)** — the real plugin in a
   real (isolated) opencode service against the router and a mock router.

The standing rule: after **any** code change, `pnpm typecheck` and
`pnpm test` must pass — never complete work with a red suite.

Companions: [`design.md`](design.md) describes how the implementation
works; [`futures.md`](futures.md) lists what is not done yet; the
[README](../README.md) and
[`options.example.jsonc`](../options.example.jsonc) cover installation
and options.

---

## 1. Unit tests (Vitest)

`pnpm test` runs `vitest run` over `src/test/**/*.test.ts`, a few
seconds wall time:

```sh
pnpm test                          # all suites
pnpm test src/test/map.test.ts     # one suite
pnpm test -t "alias"               # tests whose name matches
```

**Design.** Every module under test is a pure
function/class with its dependencies — the fetch implementation, timers,
logging — **injected**, so tests never touch the opencode runtime, the
network, or the filesystem; only `src/index.ts` (the lifecycle wiring)
is outside the unit layer, and its behavior is pinned down by the pure
functions it delegates to plus the live verification of
[§3](#3-live-verification).

| Suite | What it covers |
| --- | --- |
| `discover.test.ts` | `parseModelsList` response-shape validation (valid list, empty list, non-array, bad JSON, missing `data` — each → models or `null` correctly); the plain single-instance shape (no `status`/`architecture`, has `meta` — design.md §3.4); Basalt shape parsing, auto-detection from row markers (`owned_by: "basalt"` / `reasoning`), explicit `engine` override, normalized lowest-to-highest tiers plus `"none"` off flag, retained `asleep`, and dropped verbose fields/top-level `models` duplicate (design.md §3.5); `fetchModels` resolving the engine; fetch failure → `null` (injected fetch stub); `ctxSizeFromArgs` (present / absent / malformed); the llama.cpp status classifier and `propsCall` gate across all six `status.value` values, plus missing-`status` → treated as loaded, and the `propsForUnloaded: "autoload"` path; Basalt status classification and props eligibility (loaded/unloaded safe with `autoload=false` regardless of policy, loading/failed skip, `failed` unloaded-like, `loading` transient, `asleep` not unloaded) |
| `props.test.ts` | the whitelist parse (fixture: captured live props with `chat_template` replaced by a short sentinel containing `__media__`): projection is exactly `{ n_ctx, caps, modalities, is_sleeping, hasEnableThinking, effortLevels }`, and the **serialized** projection contains no `chat_template` key and no `__media__`/template substring (the hygiene invariant, design.md §3.2); `effortLevels` from the structured field — server order preserved, duplicates dropped, absent on the legacy-build fixture → empty, `supports_reasoning_effort: false` → empty, malformed field values → empty (the pre-b11944 degradation: no effort variants); error body → `HTTP <status>: <error.message>`; bad JSON / non-object / missing fields → `null` or partial projection with safe defaults; fetch failure → `null`; plain-server props fixture (`is_sleeping` both true and false) → identical projection shape (the props response is universal); Basalt reduced caps (`supports_tool_calls` satisfies tools with no `supports_tools`), template/card/path hygiene, and empty props effort levels (tiers come from the list); the pure props-cache helpers: fresh projection updates the entry, unchanged content → `dirty: false` (no storage write), id absent from the live list → evicted, recorded `--ctx-size` changed since the fetch → dropped (preset repointed), runtime `n_ctx` differing from the arg (server padding, per-slot split) → **kept**, legacy entry without a recorded arg → dropped once while the arg is present, inert when the arg is absent on both sides, serialized cache contains only scalars |
| `sse.test.ts` | the frame parser (injected chunks/clock): `data: {json}\n\n` framing, frames split across chunk boundaries, multiple frames per chunk, malformed frames skipped without crashing, `parseSseEvent` validation (event-name-agnostic); the scheduler's coalescing: N events while a refresh is in flight → exactly one extra rerun, events <1 s after the last completion dropped, the pending-rerun bypassing the interval; the backoff schedule 1 s, 2 s, 4 s, … capped at 60 s; 404/405 → disabled, no reconnect |
| `map.test.ts` | the full-coverage mapping (fixtures from the captured live responses, plus the synthesized Basalt fixtures): every entry maps to a valid `Model.Info` with required fields; `limit.context` precedence (override ▸ props `n_ctx` ▸ `--ctx-size` present/absent/malformed ▸ `meta.n_ctx` ▸ default; props-vs-args mismatch → props win, no warning); modality mapping (props `modalities` first, `/models` `input_modalities` fallback including the text-only entry when props are null, plain-server entry with props and without); variant derivation (Qwen fixture → exactly `low/medium/xhigh/no-think` in the server's reported order; the legacy-build fixture without the levels field → no effort variants, `no-think` intact; `supports_reasoning_effort: false` suppresses effort variants while no-think still emits; no props → `defaults.variants`/[]; `autoVariants` / `noThinkVariant` off; `variantReasoningEfforts` restriction); Basalt mapping (list-level tiers normalized lowest-first with `"none"`→`no-think`, tiers available without props, template mentions do not produce `no-think`, `supports_tool_calls` yields tools, `asleep` stays enabled, `failed` follows include/disable policy, `loading` stays selectable, `autoVariants: false` → defaults); cached vs fresh props — a cached projection yields the same `Model.Info` as a fresh one (source-agnostic), fresh beats cache, an invalidated entry falls back to defaults, not an error; override precedence in loaded and unloaded states; **aliases** (own `id` + target's `modelID` + target's props-derived values with alias-level overrides on top; target absent → omitted; target hidden by `includeUnloaded: false` → skipped; key colliding with a discovered id → rejected; alias of a disabled target inherits `enabled: false` unless overridden); **extraVariants** (merged into the derived set with derived order kept; same-`id` extra replaces; composes with an explicit `variants` base); the unloaded policies (include / exclude / disable); **the exclusion filter** (`filterExcluded`: a null pattern keeps every entry, the default pattern drops the `models--…` ids, custom patterns with `.test` semantics — unanchored = substring; an excluded entry is absent from the `buildInventory` output and an alias targeting one is skipped with one warn) |
| `options.test.ts` | the map form: each provider resolved from its own entry (built-ins fill the gaps), bare-string → `{ url }` shorthand, per-key precedence `ctx ▸ file ▸ built-in`, provider ids unioned across sources, `url` validation (invalid → fallback), `engine` per provider with `"auto"` default and invalid-value fallback, `headers` merged per key, non-object/`null` entries skipped, no provider anywhere → empty map, the full option set for one provider; the legacy flat form (a string `providerID` key): read as one provider named by that key, per-key merge against a legacy file, a map-form ctx mixed with a legacy file for the same provider; `stripJsonc` (comments, trailing commas, string-awareness), missing file, the malformed-file throw that lets the caller degrade, the non-throwing fallback for invalid values; per-provider leaf merges (`defaults` built-in ▸ file ▸ ctx; `overrides` per id then per field; `aliases` per key) and per-provider `variantReasoningEfforts` / `excludeModels` (the `^models--` default; explicit null from either source disables; an uncompilable regex source falls back like any invalid value); the built-in defaults |
| `hash.test.ts` | `canonicalHash` stability (same input → same hash), sensitivity to real changes (context size, variant add/remove, enabled flip,
display name — incl. a name-only change, which is all a prettify-rule update
or a per-model name override produces), insensitivity to entry order and to ignored fields (args/preset text, cache timestamps); the props jinja cannot leak by construction (never projected) |

**Fixtures** (`src/test/fixtures/`): the router `/models` list and the
props responses are captured live (trimmed; every `chat_template`
replaced by a short sentinel containing `__media__`, so the hygiene
assertion runs against the real shape with the real hazard string); the
router props fixture carries the current build's response, including
the structured effort fields, and a legacy sibling is the same response
without them (the pre-b11944 degradation case); the plain
single-instance fixtures (`plain-models.json`, `plain-props.json`) are
synthesized per the design.md §3.4 matrix — no `status`, no
`architecture`, `meta` present, `is_sleeping` exercised as both true and
false — since the unit layer runs against no live plain server. The
Basalt fixtures (`basalt-models.json`, `basalt-props-loaded.json`) are
synthesized per the design.md §3.5 surface — including the opt-in lazy
loading statuses `loaded`/`unloaded`/`loading`/`failed`, `asleep`,
highest-first `supported_efforts` with a `none` tier, a top-level
`models` duplicate to ignore, reduced `chat_template_caps` without
`supports_tools`, and a sentinel template with `__media__` — so the
engine profile layer is exercised without a live Basalt service.

## 2. Static checks & CI

- **Typecheck**: `pnpm typecheck` = `tsc --noEmit` over `src/` including
  the tests. `tsconfig.json`: `strict` plus the extended strictness set
  (`noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`,
  `noFallthroughCasesInSwitch`, `noImplicitOverride`,
  `noUncheckedSideEffectImports`, `erasableSyntaxOnly`),
  `module`/`moduleResolution` `NodeNext`, target/lib `ES2022`,
  `noUncheckedIndexedAccess`, `skipLibCheck`, `noEmit`.
- **Toolchain**: Node + pnpm from [`mise.toml`](../mise.toml)
  (pnpm adopted from `package.json`'s `packageManager` field);
  `mise install` provisions it.
- **CI** (`.github/workflows/ci.yml`, on push to `main` and on PRs):
  `jdx/mise-action` (no `version` input — the action defaults to the
  newest stable mise release at least 24 h old; `"latest"` is *not* a
  magic value and would be interpolated literally into the release
  download URL), then `pnpm install --frozen-lockfile`, typecheck,
  `vitest run`.
- **Release gate** (`.github/workflows/release.yml`, on a daily
  schedule and manual trigger): a release guard (skip when nothing has
  merged since the last release tag), then the same
  install/typecheck/test gate, then version computation and
  `npm publish` via trusted publishing — see the
  [README](../README.md) (Publishing).
- There is no build step and no E2E suite in CI; live verification
  (§3) is manual.

## 3. Live verification

Live verification runs the **real plugin inside a real opencode
service** with a real provider config. The user's daily opencode
service is never touched (AGENTS.md → environment boundaries); all of
it happens on an isolated scratch instance.

### 3.1 The scratch instance

The scratch is managed by `scripts/e2e-oc-server.mjs` (a single
dependency-free Node file):

```sh
node scripts/e2e-oc-server.mjs --provider <id>=<baseURL>  # the verification service
node scripts/e2e-oc-server.mjs --mock                     # the built-in mock router (§3.2)
node scripts/e2e-oc-server.mjs --stop | --wipe            # tear it down
```

It brings up `opencode serve --service` on a loopback port under a
**private XDG tree** (scratch root `tmp/e2e-oc-server` at the repo root
by default — the gitignored `tmp` directory — `--scratch` to move it)
and writes a single plugin entry — this repo
as a local-directory entry, exactly what a development install looks
like. By default the config has **no providers section**: the plugin
provisions the provider record itself from its options
(`options: { <id>: { url: <baseURL> } }`, design.md §7.1).
`--legacy-config` writes the pre-map config instead (a `providers.<id>`
entry plus the legacy flat plugin options with a `providerID` key) to
verify the back-compat path. The tree must cover **all four** XDG
roots — `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME`, and
`XDG_CACHE_HOME` — not just config and state: opencode's own database
and the plugin's `ctx.storage` rows (`inventory:<id>`,
`props-cache:<id>`) persist under the **data** root, so a shared data
root would write into the daily service's database.

The script also encodes the practicalities that trip up a manual
setup:

- Plain `serve` returns 401 on `/api/*` in this deployment; the
  `--service` form generates the Basic-auth password itself (opencode
  2.4.1 ignores `OPENCODE_SERVER_PASSWORD`) and persists it to
  `$XDG_STATE_HOME/opencode/service.json` — the script recovers it
  and prints it in the summary.
- **Ready** means the API answers *and* the plugin has published the
  provider (≥1 model under the provider id in `/api/model`): the
  plugin activates lazily on the first provider/model traffic
  (design.md §9.2), which the script's own readiness probe is what
  triggers.
- Idempotent and ownership-guarded: a running scratch on the port is
  reused (its recorded mode must match — `--restart` to switch), a
  dead mock router is restarted, and any *foreign* process on the
  port is refused, never touched.
- One provider per scratch by construction of the script (its
  readiness probe watches a single provider id); a second provider is
  verified by hand-editing the scratch config's options map — the
  supervisor re-activates the plugin on the config change (design.md
  §9.2).

Verification observes **side effects**, not log lines: the model
listing via the service API, the provisioned provider record
(`/api/provider`), `ss` sockets to the router, the plugin storage rows
(`inventory:<id>`, `props-cache:<id>`), and the mock router's request
log. The log carries routine lifecycle markers (design.md §9.4) — the
load line at activation, the SSE close/reconnect pair per idle cycle,
the publish line on each republish — so the signal in it is an
unexpected warn or error line, not the absence of lines.

### 3.2 Deterministic SSE via the built-in mock router

`--mock` mode starts the script's built-in mock llama.cpp router on
`127.0.0.1:8091`: one loaded model, a fixed props payload (default:
this repo's pre-b11944 fixture
`src/test/fixtures/router-props-loaded-legacy.json`, the degradation
shape; `--props <file>` overrides), every request — plus any
`Authorization` header — appended to `mock-requests.log`, and
`POST /__frame` (a JSON body; default the wildcard `models_reload`
frame) that emits a chosen SSE frame to the open streams. It makes the
event path deterministic without mutating the live router:

- a single emitted frame → exactly **one off-cycle** `GET /v1/models`
  (the event fired a refresh, not the timer);
- a 3-frame burst → 3 refreshes (the scheduler semantics of design.md
  §5 step 10: a pending rerun bypasses the 1 s interval, and events
  during an in-flight run chain exactly one further rerun).

The live router's own SSE path is verified separately by raw-socket
frame capture and by the router's `?reload=1` broadcast canary: the
captured live frame is `data: {"model":"*","event":"models_reload"}`
(wildcard, no `data` field — `parseSseEvent` is event-name-agnostic, so
any event type drives the same refresh).

### 3.3 What live verification has established

Current state, against the router-mode verification service (the
machine-specific details of it are in `docs/local.md` if present):

- Initial publish: the full inventory appears with correct
  limits/capabilities, including the `video` input modality on the
  loaded model from live `/props` — richer than a static config entry
  would carry. The derived variant set for the loaded model's Qwen3.8
  template is `low / medium / xhigh / no-think`, from the service's
  structured `reasoning_effort_levels` (design.md §3.2).
- SSE: event → off-cycle refresh (§3.2); the `?reload=1` broadcast
  delivers the `models_reload` frame; the stream's ~300 s idle close
  (Bun client stack — the router keeps its end open) is handled as
  designed: one warning, backoff reconnect, immediate catch-up refresh
  (design.md §9.3). A second `ESTAB` socket to the mock during E2E is
  Bun's keep-alive pool holding a connection, not a second SSE stream.
- Provisioning (design.md §7.1): with **no `providers` section** in
  the config, the plugin provisions the record — the package rewritten
  to the bundled `@opencode/ai/providers/openai-compatible`,
  `activation: "enabled"`, `settings.baseURL` from the `url` option,
  `settings.provider` set to the provider id — and publishes the full
  inventory; the same record then serves OpenCode's chat requests.
- Config wins per key: a `providers.<id>` entry's `settings.baseURL`
  overrides the `url` option (verified with the option pointing at a
  dead port and the config at the live service: the record settles on
  the config value, the plugin's fetches land on the live service, and
  the provisioned headers ride on them).
- Multi-provider: one entry managing two provider ids against the same
  mock — independent runtimes (per-provider storage keys, per-provider
  headers: one id's requests carry the `Authorization` header, the
  other's do not); a hand-edited config change re-activates the plugin
  and both ids republish.
- Trailing `/v1`: a base URL with a trailing `/v1` is tolerated — the
  models list is fetched under `/v1` while `/props` and `/models/sse`
  go to the service root (the mock's request log shows both forms).
- Pre-seed: with a stored inventory, all models are present at boot
  before the first successful refresh — the startup race (design.md
  §9.2) recovers within ~1 s on the SSE-retry catch-up, and under the
  legacy config form it is silent: the missing-URL warning waits for
  the missingness to persist across a cycle, and the benign race
  resolves before it fires.
- Pre-b11944 degradation: a props response without the effort fields
  (cap set, `enable_thinking` in the template — the mock router, §3.2)
  publishes **no effort variants**, `no-think` intact, and everything
  else (tools, modalities, `limit.context`) unchanged (design.md §6.2).
- Exclusion filter (`excludeModels`): the default `^models--` registers
  the presets while the router's models-directory-discovered
  `models--…` entry is absent from the published inventory; a custom
  regex excludes the matching ids, and `null` registers every entry
  (design.md §7.2).
- The verified install is the dev local-directory entry (a
  `"package": "<local path>"` plugin entry), which the scratch
  harness always uses.

### 3.4 Open checklist

Items the checklist calls for that have **not** been run live yet —
they are the open verification work (blockers and rationale in
futures.md §1.1; running any of them means a deliberate window where
the verification service is stopped or mutated, so they need the
user's go-ahead):

1. **Outage**: stop the service → the model listing keeps showing the
   last-good inventory (no blanking; one warn per poll).
2. **Recovery**: restart the service → the inventory reconciles.
3. **Load-state flips + props cache**: load an unloaded preset →
   template-derived variants appear within one poll (one rebuild; cache
   seeded); let it go idle → `sleeping`, variants persist; force-unload
   → variants persist from the cache (no revert, no rebuild); restart
   the scratch instance with the service stopped → inventory *and*
   cached variants restore from storage; remove the preset → entry
   disappears and its cache entry is evicted from the plugin storage's
   `props-cache` row.
4. **Plain single-instance server**: a local
   `llama-server -m <small.gguf> --ctx-size 4096 --port 8081` (no
   router) behind a scratch provider entry (`--provider
   plain=http://127.0.0.1:8081` — a `"plain"` key in the options map,
   provisioned by the plugin) → one model with props-derived
   capabilities and the derived variant set; no 400s; `limit.context`
   = 4096 via props `n_ctx`; with `--sleep-idle-seconds 30` let it
   sleep → the model stays listed, variants persist, polls wake nothing
   (cached props).

When an item is run and passes, remove it from this list and fold the
result into §3.3 as current-state prose (the list is deleted wholesale
when done, never ticked off).

## 4. When to run what

| Change | Minimum verification |
| --- | --- |
| Pure modules (`discover`, `props`, `sse`, `map`, `options`, `hash`) | `pnpm typecheck` + `pnpm test` |
| `src/index.ts` lifecycle wiring (refresh loop, SSE connection, storage plumbing) | + the scratch instance: boot, initial publish, a config reload, dispose (open-checklist item 3's restart step covers the storage restore) |
| SSE behavior (frame parser, scheduler, connect/retry) | + the mock-router determinism checks (§3.2) |
| Options surface | `options.test.ts` (map form, legacy form, per-key precedence) + the scratch instance with the changed `options.jsonc` |
| User-facing behavior (install, config, options, service notes) | update `README.md` and/or `options.example.jsonc` (AGENTS.md → documentation updates) |
| Any change before a push | `pnpm typecheck` + `pnpm test` green; if live behavior changed, the relevant §3.4 item too |

