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
| `discover.test.ts` | `parseModelsList` response-shape validation (valid list, empty list, non-array, bad JSON, missing `data` — each → models or `null` correctly); the plain single-instance shape (no `status`/`architecture`, has `meta` — design.md §3.5); fetch failure → `null` (injected fetch stub); `ctxSizeFromArgs` (present / absent / malformed); the status classifier and `propsCall` gate across all six `status.value` values, plus missing-`status` → treated as loaded, and the `propsForUnloaded: "autoload"` path |
| `props.test.ts` | the whitelist parse (fixture: captured live props with `chat_template` replaced by a short sentinel containing `__media__`): projection is exactly `{ n_ctx, caps, modalities, is_sleeping, templateHash, hasEnableThinking, effort }`, and the **serialized** projection contains no `chat_template` key and no `__media__`/template substring (the hygiene invariant, design.md §3.2); static candidate extraction on the Qwen fixture (acceptance guard `('xhigh','medium','low')`, default level `xhigh`, comparison literals including the alias `high`), the guard-less degradation to comparison literals, digest stability for identical fixtures; error body → `HTTP <status>: <error.message>`; bad JSON / non-object / missing fields → `null` or partial projection with safe defaults; fetch failure → `null`; plain-server props fixture (`is_sleeping` both true and false) → identical projection shape (the props response is universal); the pure props-cache helpers: fresh projection updates the entry, unchanged content → `dirty: false` (no storage write), id absent from the live list → evicted, cached `n_ctx` ≠ `--ctx-size` → dropped, serialized cache contains only scalars |
| `probe.test.ts` | render classification (injected fetch stubs): distinct prompt hashes → mapped, hash ≡ baseline → default-alias, HTTP 500 → rejected — and the error body's jinja source snippet must never appear in any returned value or log (hygiene assertion); emission labels: alias class `{high, xhigh}` → canonical `xhigh` (acceptance-guard member rule), probe failure → static guard set fallback, 404 → unsupported flag with no retry; return values carry hashes only — no prompt content, no `__media__` substring |
| `sse.test.ts` | the frame parser (injected chunks/clock): `data: {json}\n\n` framing, frames split across chunk boundaries, multiple frames per chunk, malformed frames skipped without crashing, `parseSseEvent` validation (event-name-agnostic); the scheduler's coalescing: N events while a refresh is in flight → exactly one extra rerun, events <1 s after the last completion dropped, the pending-rerun bypassing the interval; the backoff schedule 1 s, 2 s, 4 s, … capped at 60 s; 404/405 → disabled, no reconnect |
| `map.test.ts` | the full-coverage mapping (fixtures from the captured live responses): every entry maps to a valid `Model.Info` with required fields; `limit.context` precedence (override ▸ props `n_ctx` ▸ `--ctx-size` present/absent/malformed ▸ `meta.n_ctx` ▸ default; props-vs-args mismatch → warn, props wins); modality mapping (props `modalities` first, `/models` `input_modalities` fallback including the text-only entry when props are null, plain-server entry with props and without); variant derivation (Qwen fixture → exactly `low/medium/xhigh/no-think`; alias class emits one canonical variant; rejected levels never emitted; `supports_reasoning_effort: false` suppresses effort variants while no-think still emits; no props → `defaults.variants`/[]; `autoVariants` / `noThinkVariant` off; `variantReasoningEfforts` restriction); cached vs fresh props — a cached projection yields the same `Model.Info` as a fresh one (source-agnostic), fresh beats cache, an invalidated entry falls back to defaults, not an error; override precedence in loaded and unloaded states; **aliases** (own `id` + target's `modelID` + target's props-derived values with alias-level overrides on top; target absent → omitted; target hidden by `includeUnloaded: false` → skipped; key colliding with a discovered id → rejected; alias of a disabled target inherits `enabled: false` unless overridden); **extraVariants** (merged into the derived set with derived order kept; same-`id` extra replaces; composes with an explicit `variants` base); the unloaded policies (include / exclude / disable) |
| `options.test.ts` | `resolveOptions` precedence matrix (`ctx.options` ▸ file ▸ built-ins), the per-leaf merges (`defaults` built-in ▸ file ▸ ctx; `overrides` per id then per field; `aliases` per key), `stripJsonc` (comments, trailing commas, string-awareness), missing file, the malformed-file throw that lets the caller degrade, and the non-throwing fallback for invalid values |
| `hash.test.ts` | `canonicalHash` stability (same input → same hash), sensitivity to real changes (context size, variant add/remove, enabled flip), insensitivity to entry order and to ignored fields (args/preset text, cache timestamps); the props jinja cannot leak by construction (never projected) |

**Fixtures** (`src/test/fixtures/`): the router `/models` list and the
props responses are captured live (trimmed; every `chat_template`
replaced by a short sentinel containing `__media__`, so the hygiene
assertion runs against the real shape with the real hazard string); the
plain single-instance fixtures (`plain-models.json`, `plain-props.json`)
are synthesized per the design.md §3.5 matrix — no `status`, no
`architecture`, `meta` present, `is_sleeping` exercised as both true and
false — since the unit layer runs against no live plain server.

## 2. Static checks & CI

- **Typecheck**: `pnpm typecheck` = `tsc --noEmit` over `src/` including
  the tests. `tsconfig.json`: `strict`, `module`/`moduleResolution`
  `NodeNext`, target/lib `ES2022`, `noUncheckedIndexedAccess`,
  `skipLibCheck`, `noEmit`.
- **Toolchain**: Node 26 + pnpm from [`mise.toml`](../mise.toml)
  (pnpm adopted from `package.json`'s `packageManager` field);
  `mise install` provisions it.
- **CI** (`.github/workflows/ci.yml`, on push to `main` and on PRs):
  `jdx/mise-action` (no `version` input — the action defaults to the
  newest stable mise release at least 24 h old; `"latest"` is *not* a
  magic value and would be interpolated literally into the release
  download URL), then `pnpm install --frozen-lockfile`, typecheck,
  `vitest run`.
- **Publishing gate** (`.github/workflows/publish.yml`, on push to
  `main`): the same install/typecheck/test gate, then version
  computation and `npm publish` via trusted publishing — see the
  [README](../README.md) (Publishing).
- There is no build step and no E2E suite in CI; live verification
  (§3) is manual.

## 3. Live verification

Live verification runs the **real plugin inside a real opencode
service** with a real provider config. The user's daily opencode
service is never touched (AGENTS.md → environment boundaries); all of
it happens on an isolated scratch instance.

### 3.1 The scratch instance

`opencode serve --service` under a **private XDG tree**, with the same
provider config as the daily service. Two practicalities:

- Plain `serve` returns 401 on `/api/*` in this deployment; the
  `--service` form writes its Basic-auth password to
  `$XDG_STATE_HOME/opencode/state/opencode/service.json`.
- Verification observes **side effects**, not log lines: the model
  listing via the service API, `ss` sockets to the router, the plugin
  storage rows (`inventory`, `props-cache`), and the mock router's
  request log. A healthy plugin run is completely silent (design.md
  §9.4), so log absence is the healthy signal.

The plugin loads through the local-directory entry (the repo path as
`package`), which is exactly what a development install looks like.

### 3.2 Deterministic SSE via a local mock router

A small Python mock router on `127.0.0.1:8091` (logs every request,
emits chosen SSE frames) makes the event path deterministic without
mutating the live router:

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
  would carry. The one-time `/apply-template` probe runs on the first
  refresh for the loaded model (no inference), and the derived variant
  set for the loaded model's Qwen3.8 template is
  `low / medium / xhigh / no-think`.
- SSE: event → off-cycle refresh (§3.2); the `?reload=1` broadcast
  delivers the `models_reload` frame; the stream's ~300 s idle close
  (Bun client stack — the router keeps its end open) is handled as
  designed: one warning, backoff reconnect, immediate catch-up refresh
  (design.md §9.3). A second `ESTAB` socket to the mock during E2E is
  Bun's keep-alive pool holding a connection, not a second SSE stream.
- Pre-seed: with a stored inventory, all models are present at boot
  before the first successful refresh — the startup race (design.md
  §9.2) recovers within ~1 s on the SSE-retry catch-up.
- The verified install is the dev local-directory entry (a
  `"package": "<local path>"` plugin entry); the switch to the
  published spec is an open decision (futures.md §2.1).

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
   router) behind a scratch provider entry (`providerID: "plain"`
   plugin entry) → one model with props-derived capabilities and the
   derived variant set; no 400s; `limit.context` = 4096 via props
   `n_ctx`; with `--sleep-idle-seconds 30` let it sleep → the model
   stays listed, variants persist, polls wake nothing (cached props,
   probe gated on `is_sleeping`).

When an item is run and passes, remove it from this list and fold the
result into §3.3 as current-state prose (the list is deleted wholesale
when done, never ticked off).

## 4. When to run what

| Change | Minimum verification |
| --- | --- |
| Pure modules (`discover`, `props`, `probe`, `sse`, `map`, `options`, `hash`) | `pnpm typecheck` + `pnpm test` |
| `src/index.ts` lifecycle wiring (refresh loop, SSE connection, storage plumbing) | + the scratch instance: boot, initial publish, a config reload, dispose (open-checklist item 3's restart step covers the storage restore) |
| SSE behavior (frame parser, scheduler, connect/retry) | + the mock-router determinism checks (§3.2) |
| Options surface | `options.test.ts` precedence matrix + the scratch instance with the changed `options.jsonc` |
| User-facing behavior (install, config, options, service notes) | update `README.md` and/or `options.example.jsonc` (AGENTS.md → documentation updates) |
| Any change before a push | `pnpm typecheck` + `pnpm test` green; if live behavior changed, the relevant §3.4 item too |

