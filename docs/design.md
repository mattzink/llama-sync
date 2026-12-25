# Design

This document describes how `llama-sync` works **today**: its purpose,
architecture, the engine service surfaces it consumes (llama.cpp in both
server modes and Basalt), the refresh algorithm, the mapping to
`Model.Info`, configuration, and its error, recovery, and persistence
behavior. It reflects the current implementation in `src/`.

For installation and options, see the [README](../README.md) and
[`options.example.jsonc`](../options.example.jsonc); for testing (unit,
static, live verification), see [`testing.md`](testing.md); for candidate
future work, see [`futures.md`](futures.md).

## 1. Purpose

`llama-sync` is an **OpenCode V2 plugin** that keeps a **live model
inventory** for one or more custom OpenAI-compatible providers backed by
llama.cpp services (`llama-server`, or its router mode with multiple
presets) or Basalt. One plugin entry manages every provider in its
options map. It watches each service's management endpoints — `GET
/models` for the list, `GET /props` for per-model knowledge, and the
llama.cpp router's `GET /models/sse` stream for change notification
where present — and publishes the models to OpenCode's provider registry
with correct limits, capabilities, and thinking/reasoning **variants**,
so that models never have to be listed by hand in `opencode.jsonc`. The
plugin also provisions each managed provider's registry record (the
OpenAI-compatible package, an enabled activation, the service settings),
so the providers need no `opencode.jsonc` entry at all (§7.1).

OpenCode's built-in model discovery covers local **Ollama**, **LM
Studio**, and **vLLM** providers, and config-driven gateway discovery
(`providers.<id>.discovery` with the `openai`, `openrouter`, or
`litellm` formats) that reads a gateway's model list and, for the latter
two formats, the metadata the gateway reports. For llama.cpp the
`openai` format yields model ids only (plus models.dev catalog metadata
when an id matches); across all formats the native path requires a
provider config entry, never calls `/props`, and has no engine-specific
load status, SSE stream, persisted props, or per-model options and
aliases. A plugin is the mechanism that supplies those for llama.cpp and
Basalt.

**Support scope:** any recent llama.cpp server (the b11277 generation —
the builds that serve `GET /props` including `chat_template_caps`) in
either mode — **router mode** (multiple presets, each a child
`llama-server` process) or **plain single-instance `llama-server`** (one
model, no `status` enrichment) — and **Basalt**, an OpenAI-compatible
server whose lazy-loading feature is opt-in on the service; when enabled,
its `/models` rows can report `loaded`, `unloaded`, `loading`, or `failed`
states, its `/props` answers for loaded and unloaded models as a
metadata-only read, and its reasoning tiers live on the list rows rather
than in props (§3.5). Effort variants for
llama.cpp derive from the structured reasoning-effort fields added in
**b11944** (§3.2); on builds before that the plugin runs unchanged and
simply emits no effort variants. The engine adapter layer (§2.2) detects
or enforces the engine per provider (`engine: "auto" | "llamacpp" |
"basalt"`, §7.2). The llama.cpp compatibility matrix and the fallback
chain for every router-only field are in
[§3.4](#34-router-vs-plain-single-instance).

What OpenCode gets:

- **Dynamic inventory** — each managed provider's model list is fetched
  from `GET {baseURL}/models` at plugin load and refreshed on service
  events and by a periodic safety-net poll while the OpenCode service runs.
- **No restart to see changes** — adding or removing a model on the
  service (a router preset; on a plain server, swapping the model file)
  appears in or disappears from OpenCode's model list within one refresh
  cycle.
- **Per-model config out of `opencode.jsonc`** — display names, limits,
  capabilities, and variants live in versioned plugin options, not the
  global config.
- **Service-derived model knowledge** — per-model capability flags,
  context limit, and modalities are derived from `GET /props`, and
  thinking/reasoning variants come from the engine's structured effort
  tiers (llama.cpp props fields or Basalt list-level reasoning), with the
  last-known props projection **persisted** so a llama.cpp model that is
  currently unloaded still carries its previously derived values
  ([§8](#8-persistence-and-change-detection)).

The plugin is **read-only by default**: it never causes a model to load
(llama.cpp props are fetched only for `loaded`/`sleeping` models, always
with `autoload=false`; Basalt `/props` for loaded and unloaded rows is a
metadata-only read that never loads, and loading/failed rows skip the
call), it never publishes an empty list on a failed fetch, and it never
throws out of `setup(ctx)` — the OpenCode server keeps running in every
failure mode.

**Non-goals:** no model load/unload control (no `POST /models/load` /
`POST /models/unload`); no per-model request behavior — the mapped
`Model.Info` deliberately sets no `settings`, `headers`, `body`,
`package`, or `family` (§6.1); the plugin provisions the provider
*record* (package, activation, settings, headers — §7.1) but never
per-request fields; no auth of its own (it forwards the headers the
options or the user's provider config supply, §7.1); no TUI extension;
no V1 compatibility; no retention of the `/props` jinja `chat_template`
([§3.2](#32-get-props--per-model-properties)).

## 2. Architecture

### 2.1 Repository layout

```text
llama-sync/
├── mise.toml                   # dev tooling: node; pnpm adopted from
│                               #   package.json `packageManager`;
│                               #   node_modules/.bin on PATH; `setup` task
├── package.json                # name: llama-sync, type: module,
│                               #   exports { ".": "./src/index.ts" },
│                               #   packageManager (pnpm), and the
│                               #   @opencode/plugin dependency
├── pnpm-lock.yaml
├── tsconfig.json               # strict, NodeNext, ES2022, noEmit for checks
├── .gitignore
├── README.md                   # user-facing: install, options, service notes
├── LICENSE                     # MIT
├── options.example.jsonc       # documented option set (copied to options.jsonc)
├── index.ts                    # one-line re-export for local-directory installs
├── docs/
│   ├── design.md               # this file
│   ├── futures.md              # candidate future work
│   ├── testing.md              # the testing strategy
│   └── local.md                # machine-specific env (git-ignored, optional)
├── .github/workflows/
│   ├── ci.yml                  # typecheck + unit tests on push/PR
│   └── release.yml             # scheduled release: typecheck + test
│                               #   gate, npm publish (trusted
│                               #   publishing), tagged GitHub release
├── scripts/
│   └── e2e-oc-server.mjs       # live-verification scratch lifecycle:
│                               #   start/reuse/stop/wipe the isolated
│                               #   opencode instance (testing.md §3.1)
└── src/
    ├── index.ts                # Plugin.define entry: per-provider
    │                           #   lifecycle, refresh loop, SSE connection,
    │                           #   provider-record provisioning,
    │                           #   ctx.storage plumbing
    ├── discover.ts             # fetch + defensive parse of GET /models (pure);
    │                           #   engine selection + minimal projection
    ├── engines/                # per-engine adapter profiles (pure):
    │   ├── types.ts            #   shared engine/variant interfaces
    │   ├── index.ts            #   registry, auto-detection, profile lookup
    │   ├── llamacpp.ts         #   llama.cpp status/props/variant rules
    │   └── basalt.ts           #   Basalt status/props/reasoning rules
    ├── props.ts                # fetch + whitelist parse of GET /props (drops
    │                           #   jinja; engine-neutral caps); pure
    │                           #   props-cache merge/evict/validate helpers
    ├── sse.ts                  # SSE frame parser, event validation, coalescing
    │                           #   scheduler, backoff schedule (pure); the live
    │                           #   connection lives in index.ts
    ├── map.ts                  # (entry, props, options) → Model.Info (pure)
    ├── options.ts              # option resolution: the provider id →
    │                           #   options map (ctx.options ▸
    │                           #   options.jsonc ▸ built-ins, per provider,
    │                           #   per key) (pure)
    ├── hash.ts                 # canonical change-detection hash (pure)
    └── test/                   # suites + captured/synthesized JSON fixtures
```

**Dev tooling via mise**: `mise.toml`
pins `node = "26"`, adopts the pnpm version from `package.json`'s
`packageManager` field (`idiomatic_version_file_enable_tools = ["pnpm"]`),
puts `node_modules/.bin` on PATH, and defines a `setup` task. `mise
install` provisions everything locally; CI installs the same toolchain
with `jdx/mise-action` before `pnpm install --frozen-lockfile`
([testing.md](testing.md) §2).

The root `index.ts` re-exports `./src/index.js` in one line. It exists
only because OpenCode resolves *local-directory* plugin entries to
`<dir>/index.*` at the directory root (it does not read `package.json`
`exports` for that case); npm and git installs go through `exports["."]`
and are unaffected.

### 2.2 Module responsibilities and the pure core

| Module | Role | Purity |
| --- | --- | --- |
| `src/index.ts` | `Plugin.define` entry: option resolution into the provider map, per-provider seed load, the transform registration (record provisioning + inventory publish), the per-provider refresh loop and live SSE connection, `ctx.storage` plumbing, cleanup on dispose | the **only** module that touches `ctx` |
| `src/discover.ts` | `GET {baseURL}{modelsPath}` fetch + defensive parse into the minimal `ModelEntry` projection; resolves the engine per response; the shared bounded `fetchHttp` helper; `--ctx-size` extraction; delegating status classification and the props-call gate | pure (fetch injected) |
| `src/engines/` | one profile per backend engine: response-row detection, engine-specific list extras (Basalt reasoning tiers and `asleep`), status classification, props eligibility, variant-source normalization, and SSE capability. Adding an engine adds a profile and a registry entry, not a branch in the pipeline | pure |
| `src/props.ts` | `GET {rootURL}{propsPath}` fetch + **whitelist parse** into the `ModelProps` projection (the jinja template never survives); the engine-neutral capability normalization (either tool-support flag); the structured effort-level read of §6.2; the props-cache merge/evict/validate helpers | pure (fetch injected) |
| `src/sse.ts` | SSE frame parser, event validation, burst-coalescing scheduler (`createScheduler`), reconnect backoff schedule, connect-outcome classification (404/405 → disabled) | pure |
| `src/map.ts` | `buildInventory`: each `ModelEntry` (+ props projection + options + engine profile) → `Model.Info` via the derivation chain of [§6](#6-mapping-to-modelinfo); aliases; the `excludeModels` filter (`filterExcluded`, §7.2); `selectProps` (fresh ▸ cached ▸ null) | pure |
| `src/options.ts` | `resolveOptions`: the provider id → options map (bare-string shorthand; the legacy flat `providerID` form), resolved per provider and per key — `ctx.options` ▸ `options.jsonc` sibling ▸ built-in defaults — with validation and non-throwing fallbacks; the tiny JSONC stripper | pure |
| `src/hash.ts` | `canonicalHash` over the inventory projection, `stableStringify`, `sha256Hex` | pure |

**Pure core.** Every module except `src/index.ts` takes
plain data in and returns plain data out, with its dependencies (the
fetch implementation, timers, logging) injected — so the whole derivation
pipeline is unit-testable without an OpenCode runtime, the network, or
the filesystem. `src/index.ts` is thin wiring: it owns the lifecycle, the
two HTTP connections, and the storage reads/writes, and delegates
everything else.

### 2.3 The OpenCode plugin API surface used

- `Plugin.define({ id, setup(ctx) })`; `setup` may return a cleanup
  function (called on config reload / dispose).
- `ctx.provider.transform(editor => …)` — registers a fold over the
  provider registry: `editor.update(id, fn)` mutates a provider record
  (the editor rewrites the record's `package` through the core's native
  package table on every update, §7.1), and `editor.models.set(id,
  models)` *replaces* that provider's inventory. Transforms replay in
  registration order onto a fresh base on every registry rebuild — so the
  callback reads its inventories from mutable closure-held sources, and
  the provisioned record values are re-applied on every rebuild before the
  user's own `providers` config is folded on top (§7.1).
- `ctx.provider.reload()` — republishes after the captured source changed.
- `ctx.provider.get({ providerID })` — the current provider record after
  the full fold: the plugin's provisioned values with the user's own
  `providers` entry merged over them. The plugin reads the service URL
  (the record's `settings.baseURL` ▸ the `url` option) and the headers for
  its own requests from this record ([§7.1](#71-the-service-url-is-an-option)).
- `ctx.storage.get/set` — durable JSON scoped to the plugin, per provider:
  the last-good inventory (`"inventory:<providerID>"`) and the props cache
  (`"props-cache:<providerID>"`).
- `ctx.options` — plugin options from the object-form `plugins` entry: a
  provider id → options map (§7.2).
- `ctx.location` — the Location the runtime was instantiated for (one
  runtime per live Location, §9.2); the plugin reads `directory` for
  the load log line (§9.4).
- Model construction: `{ ...Model.Info.default(providerID,
  Model.ID.make(id)), … }` with the `Provider.ID` / `Model.ID` branded
  constructors; aliasing uses OpenCode's native mechanism — `id` is the
  selectable catalog reference, `modelID` is what is sent to the provider
  (the two may deliberately differ).

### 2.4 Lifecycle at a glance

```mermaid
flowchart TD
    A["setup(ctx)"] --> B["resolve options<br/>(provider id → options map)"]
    B --> C["per provider: load stored inventory<br/>(seed source, may be empty)"]
    C --> D["register provider transform<br/>(provision records, models.set,<br/>closure-held sources)"]
    D --> E["per provider: first refresh"]
    E --> F["per provider: open SSE (router only;<br/>404/405 → disabled for life)"]
    F --> G["per provider: start safety-net poll timer"]
    G --> H{"refresh trigger:<br/>timer · SSE event · SSE (re)connect"}
    H --> I["GET /models → entries"]
    I --> J["GET /props per running entry<br/>(concurrency 2; whitelist parse)"]
    J --> L["props cache: merge, evict, validate"]
    L --> M["map → Model.Info[]<br/>(fresh ▸ cached ▸ null ▸ defaults)"]
    M --> N{"canonical hash<br/>changed?"}
    N -- no --> O["no-op (no rebuild, no storage write)"]
    N -- yes --> P["store inventory + props cache,<br/>provider.reload()"]
    P --> H
    H --> Q["dispose: clear timer, close SSE"]
```

## 3. Engine service surfaces

Everything in §3.1–§3.4 is source-verified for llama.cpp **b11277**
(commit `eae11d221`) in both server modes, and against the
`@opencode/plugin` type definitions (the authoritative plugin API
contract). The structured reasoning-effort fields (§3.2) are verified
against the **b11944** line that added them. Where a fact differs by
mode, the difference is marked;
[§3.4](#34-router-vs-plain-single-instance) collects the full matrix and
the plugin's fallback for every router-only field. §3.5 covers Basalt,
the second supported engine.

### 3.1 `GET /models` — the inventory list

`GET {baseURL}{modelsPath}` (and the identical `GET /v1/models` — both
routes are registered) returns an OpenAI-compatible list enriched with
llama.cpp details. The shape below is **router mode**; a plain
single-instance server returns a leaner entry (no `status`, no
`architecture`; `meta` present — the plugin parses both, §3.4):

```jsonc
{ "data": [ {
  "id": "qwen3.8-27b-q5xl-dflash2",
  "aliases": [], "tags": [], "object": "model", "owned_by": "llamacpp",
  "created": 1790794860,      // list-build time (Unix seconds), not a release
                              // date — all entries share one value, and it
                              // changes on every router restart (§3.4)
  "status": {
    "value": "downloading" | "downloaded" | "unloaded" | "loading" | "loaded" | "sleeping",
    "args": ["--alias", "…", "--ctx-size", "160000", /* … */],
    "preset": "…TOML text…",
  },
  "architecture": {
    "input_modalities": ["text", "image"],   // → capabilities.input (fallback link)
    "output_modalities": ["text"],           // → capabilities.output (only source)
  },
  "source": "preset", "can_remove": false,
  // `meta` also appears on router entries while the child runs (merged
  // from the child's loaded_info); absent on router entries while
  // unloaded — always present on plain entries:
  "meta": { "vocab_type": 2, "n_vocab": 248320, "n_ctx": 160000,
            "n_ctx_train": 262144, "n_embd": 5120, "n_params": 27320697856,
            "size": 20865941504, "ftype": "Q5_K - Medium" }
} ] }
```

(Plain single-instance responses additionally carry a legacy top-level
`models` array, Ollama style; the plugin reads `data[]` only.)

`source` distinguishes entries defined in the preset file (`"preset"`)
from entries the router's models-directory scan discovers
(`"models_dir"`): the scan registers each subdirectory of the models
directory under its own name, and llama.cpp's Hugging Face cache layout
names its directories `models--<org>--<repo>`, so a model stored in an HF
cache directory appears with that prefix — discovered models the preset
file does not define. The parser drops `source` in the projection; the
`excludeModels` default (§7.2) keys off the name prefix instead.

The parser retains a **minimal projection** (`ModelEntry`): `id`,
`aliases`, `tags`, `created`, `status{value, args}` (router-only),
`architecture` (router-only), and `meta.n_ctx` only. The response is
**verbose** — full llama-server argv plus the TOML preset per model — and
nothing past that projection survives the parse boundary: no preset text,
no args beyond `--ctx-size` extraction, so they can never reach storage,
logs, or the hash.

Useful derived data per entry (the fields are **router-only**; on a plain
server they are absent and the derivation chain falls through, §3.4):

- context limit → `--ctx-size <n>` in `status.args` (one fallback link in
  the `limit.context` chain, [§6](#6-mapping-to-modelinfo)); `meta.n_ctx`
  is a further fallback link;
- modalities → `architecture.input_modalities` / `output_modalities`
  (fallback link behind the props `modalities`);
- loaded state → `status.value` (also gates `/props` availability, §3.2).

Richer per-model data (capability flags, template-derived variants,
runtime `n_ctx`, fine-grained modalities) comes from `GET /props` — see
§3.2.

### 3.2 `GET /props` — per-model properties

`GET {rootURL}{propsPath}?model={model-id}&autoload=false` (rootURL =
`settings.baseURL` with a trailing `/v1` and trailing slash stripped —
llama.cpp serves `/props` at the **root**; `/v1/props` is 404). The
response **shape is universal**: a plain single-instance server builds it
with the same code path and the router merely proxies the child's
response (§3.4). The fixed query string works unchanged against both
modes.

**Parameter semantics (from source; router mode unless noted):**

- `model=` accepts the canonical model name **or any alias** — the
  server resolves alias → canonical name. There is no separate "model
  ID" to pass; the `/models` `id` *is* the canonical name.
- `autoload`: when empty, the router's global `models_autoload` applies;
  otherwise it is parsed as `"true"`/`"1"`. So `autoload=false` is a real,
  honored parameter.
- The router's `/props` is a **proxy to the child** `llama-server`
  instance: full props (including `chat_template`) exist only in a
  running child. There is no metadata-only path.
- `autoload=false` + fully **unloaded** model → HTTP 400
  `{"error": {"code": 400, "message": "model is not loaded", …}}` (by
  design). But `is_running()` covers `loaded`, `loading`, **and
  `sleeping`** — a sleeping model answers full props without being woken.
- `autoload=true` (or omitted, where the global is true) + unloaded model
  → the router's `ensure_model_ready()` **triggers a load**; on a router
  at `max_instances` that LRU-**evicts the currently loaded model**. This
  is why the plugin's default `propsForUnloaded: "never"` never issues
  load-triggering props calls (the opt-in `"autoload"` and its eviction
  hazard are documented in [§7.2](#72-the-option-set) and the README).
- **Plain single-instance server:** the `/props` handler takes no request
  at all — `model=`/`autoload=` are **ignored**, the response is the
  single model's props, and there is no 400 "not loaded" path (the model
  is loaded by construction). While sleeping it answers from its **cache**
  (`is_sleeping: true`); the endpoint is exempt from wake.

**Response for a loaded model** (key inventory; values abridged):

```jsonc
{
  "default_generation_settings": {
    "n_ctx": 160000,                            // ← authoritative context limit
    "params": { /* full sampling defaults (server-wide): temperature,
                    top_k, top_p, max_tokens: -1, n_predict: -1, … */ }
  },
  "total_slots": 1,
  "model_alias": "qwen3.8-27b-q5xl-dflash2",
  "model_ftype": "Q5_K - Medium",
  "modalities": { "vision": true, "video": true, "audio": false },
  "media_marker": "…model-specific placeholder string…",
  "chat_template": "…~10 KB of jinja…",          // never retained — see below
  "chat_template_caps": {                        // ← structured capability flags
    "supports_tools": true,            "supports_tool_calls": true,
    "supports_parallel_tool_calls": true, "supports_object_arguments": true,
    "supports_reasoning_effort": true, "supports_preserve_reasoning": true,
    "supports_system_role": true,      "supports_string_content": true,
    "supports_typed_content": true,
    // b11944 and later (absent on older builds → no effort variants, §6.2):
    "reasoning_effort_levels": ["low", "medium", "xhigh"],   // the levels the
                                                             // template renders distinctly
    "reasoning_effort_rejected": ["minimal", "max"]          // the levels it raises on
  },
  "bos_token": "…", "eos_token": "…",
  "build_info": "llama.cpp b…",
  "is_sleeping": false,
  "endpoint_slots": true, "endpoint_props": false, "endpoint_metrics": false,
  "ui": true, "ui_settings": {}, "cors_proxy_enabled": false,
  "model_path": "…GGUF snapshot path…"
}
```

**Availability by status** (the router's six `status.value` values):
`autoload=false` props succeed for `loaded` and `sleeping` (and pass
validation for `loading`, though the child may not answer yet — the
plugin treats `loading` as *not running* and skips the call); a fully
`unloaded` model returns the deterministic 400 above. So: the plugin
skips the props call for statuses without a running child, treats
per-model props failure as `null`, and the next poll picks up state
flips ([§5](#5-the-refresh-algorithm)). Thanks to the sleep window
(`--sleep-idle-seconds`), template-derived values stay fresh for models
that are loaded-but-idle; after a full unload the **persisted props
cache** (§8) carries the last-known values until the preset is removed or
repointed. **Plain single-instance servers** have no `status` field at
all: the model is `loaded` or `sleeping` by construction, and the same
availability holds via the cached-props path — the plugin treats
no-`status` entries as loaded (§3.4, §5 step 3).

**The `chat_template` is an LLM-context hazard.** The `chat_template`
field is the model's raw jinja prompt. On multimodal models it contains
llama.cpp's media-placeholder tag (`__media__`-style; the per-model form
is `media_marker`). This is a **context hazard, not a plugin bug**: the
plugin never renders or tokenizes the template, but anything that puts
the raw template into an LLM's context — an agent or human probing the
service, a log dump, an error message, or persisted text that is later
read back — makes the placeholder look like a media reference, and the
model/agent fails trying to resolve it. The rules:

- **Plugin:** `props.ts` extracts a **whitelisted projection** —
  `n_ctx`, the nine `chat_template_caps` booleans, the bounded
  `reasoning_effort_levels` name set (b11944 and later,
  [§6.2](#62-variant-derivation)), the three `modalities` booleans,
  `is_sleeping`, and the bounded `enable_thinking` signal — and discards
  every other field, including `chat_template` and `media_marker`, so
  template text can never reach `ctx.storage`, logs, `Model.Info`, or an
  error message. This also keeps storage small (no ~10 KB blob per model
  in the inventory).
- The `enable_thinking` signal is computed **in place** as a bounded
  substring read — the template is never stringified or retained
  anywhere.
- On props fetch failure only the HTTP status and `error.message` (or
  top-level `message`) are logged — bounded server text, never the
  response body.
- **Probing/debugging (agent or human):** filter the response at the
  shell boundary (a jq whitelist over known scalar fields) so the ~10 KB
  template never enters the conversation context.
- A unit test feeds a fixture whose `chat_template` contains `__media__`
  and asserts the serialized projection contains neither the
  `chat_template` key nor the `__media__` substring (testing.md §1).

**Useful derived data per entry:**

- `default_generation_settings.n_ctx` → `limit.context` (authoritative
  while loaded; it wins over `--ctx-size` in `status.args` even when the
  two differ — the runtime legitimately diverges through context padding
  and per-slot splits, [§6.1](#61-the-derivation-table));
- `chat_template_caps.supports_tools` → `capabilities.tools`;
- `chat_template_caps.supports_reasoning_effort` +
  `reasoning_effort_levels` (b11944 and later) → effort variants (§6.2);
- `enable_thinking` present in the template → `no-think` variant (§6.2);
- `modalities.{vision,video,audio}` → `capabilities.input` (finer than
  the `/models` `input_modalities`; distinguishes video);
- `is_sleeping` (universal field) — a cross-check of the router's
  `status.value: "sleeping"` and the *only* load-state signal on plain
  servers.

**The structured reasoning-effort fields** (b11944 and later):
`chat_template_caps` carries `reasoning_effort_levels` — the levels the
template renders **distinctly**, in canonical lowest-to-highest order,
with a class of levels sharing one render collapsing to its highest
member (an alias class therefore emits the canonical level) — and
`reasoning_effort_rejected` — the levels the template **raises on**,
emitted only when at least one level renders distinctly; `none` is
always excluded from `rejected` (the server never 400s it). The server
computes both with a render probe at template-parse time; literal
presence in the jinja is not support (the Qwen3.8 template quotes
`'high'` only as a **deprecated alias** and *raises* on everything
outside its acceptance set). The plugin reads the fields as the single
source of effort variants ([§6.2](#62-variant-derivation)); builds
before b11944 lack them, and those models get no effort variants.

**Not useful:** `params.max_tokens` / `n_predict` (−1 = unlimited; the
static output default stands), `model_path` / `build_info` /
`model_ftype` (ops noise).

### 3.3 Router SSE — `GET /models/sse`

Source-verified against b11277 (router `server_models` manager,
`server.cpp` route table, server README):

- **Router-mode only.** The route is registered in the "custom routes for
  router" block of `server.cpp` (alongside `POST /models`,
  `/models/load`, `/models/unload`, `DELETE /models`). Plain
  single-instance servers do not register it — the safety-net poll is the
  sole trigger there.
- **Protocol:** HTTP 200, `Content-Type: text/event-stream`; each frame
  is exactly `data: <json>\n\n` (no `event:` / `id:` / `retry:` lines).
- **Event payload:** `{"model": "<id>" | "*", "event": "<type>",
  "data": <object>}` — the `data` key is omitted when null.
- **Event types and triggers** (all the `notify_sse` call sites in the
  router manager):

  | `event` | `model` field | Trigger |
  | --- | --- | --- |
  | `models_reload` | `*` | every `load_models()` run: startup, `GET /models?reload=`, deferred post-download reload |
  | `model_status` | id | child process spawn (autoload load, explicit `/models/load`, download start); `data.status` |
  | `status_change` | id | every status transition reported by the child monitor (`loading` → `loaded`, → `sleeping`, → `unloaded`, …); `data.status` plus optional `info`, `progress`, `exit_code` |
  | `download_progress` / `download_finished` / `download_failed` | id | Hugging Face download lifecycle |
  | `model_remove` | id | `DELETE /models` |

- **Coverage:** every code path that mutates the router's in-memory model
  list emits one of the above. There is **no file watcher for the preset
  file**: editing presets on disk mutates the live list only via
  `?reload=` or a restart — and since the plugin mirrors the *live* list,
  that is exactly what it needs to track (a `?reload=` run emits
  `models_reload`).
- **No keepalive:** the stream is silent between events. The
  `--sse-ping-interval` flag (default 30 s) applies only to
  chat/completions response streaming, not to this endpoint. A clean
  close (process exit) is observable from the client; a silent network
  drop is not. The Bun client stack embedded in the opencode binary
  (Bun 1.4.4 in opencode 2.6.7) closes the idle SSE connection on a
  steady cadence of roughly six minutes in live operation even though
  the router keeps its end open — events on the stream reset the idle
  clock, so a stream that is seeing events is not closed. The cadence
  multiplies per runtime: opencode instantiates one plugin runtime per
  live Location (§9.2), so a service with several live Locations shows
  the close-and-reconnect cycle once per Location, arriving together
  because the streams all opened at activation. The plugin handles each
  close exactly as it handles any other (§9.3): one warning, backoff
  reconnect, catch-up refresh, poll as backstop.
- **Auth:** the API-key middleware applies to every route except a small
  public set (`/health`, `/v1/health`, the frontend assets — metrics is
  not public); `/models/sse` is not in it. A router run with
  `--api-key` requires the SSE connection to carry the same `Authorization`
  / `X-Api-Key` the provider record already uses for chat — the plugin
  sends the record's `headers` on it (§7.1).
- **Sleep:** the sleep-on-idle logic exists only in the server context
  (child inference processes); the router parent never sleeps — a
  persistent SSE connection neither wakes anything nor is dropped by
  sleep.
- **No history:** the stream carries only future events; the initial
  state and any post-reconnect catch-up come from a full refresh (§5).

**Design consequence:** SSE is used as a *change detector*, never as a
data source — every event (and every (re)connect) triggers the standard
full refresh, so one code path serves polling and events alike. The
`refreshMs` poll keeps running as the safety net that bounds staleness
from missed events; plain mode (no endpoint) and `sse: false` degrade to
polling-only.

### 3.4 Router vs plain single-instance

Recent llama.cpp servers run in two modes; the plugin works against both.
The matrix (source-verified on b11277):

| | **Router mode** | **Plain single-instance** |
| --- | --- | --- |
| Models | N presets, each a child `llama-server` process | exactly 1 (server process == model) |
| `GET /models` / `/v1/models` | both registered | both registered |
| Entry fields (common) | `id`, `aliases`, `tags`, `object`, `created`, `owned_by`, `meta` (router entries: only while the child runs — merged from the child's `loaded_info`; plain entries: always) | same |
| Entry fields (mode-specific) | `status{value,args,preset?,failed?}`, `architecture{input_modalities,output_modalities}`, `source`, `can_remove` | — |
| `created` | `std::time(0)` — **list-build time, not a release date** (all entries share one value; it changes on every router restart) | same |
| `GET /props` query params | `model=` (canonical or alias) + `autoload=` honored | **ignored** (handler takes no request) |
| `/props` while sleeping | child answers without waking (`is_running()` includes sleeping) | **cached** props, `is_sleeping: true`, no wake (exempt endpoint) |
| `/props` failure modes | unloaded + `autoload=false` → 400 `model is not loaded` | none — the model is always loaded or sleeping |
| Effort fields in `/props` | `reasoning_effort_levels` / `reasoning_effort_rejected` on b11944 and later (§3.2) | same — the props response shape is universal |
| Wake side effects | an autoload props call can **load** a preset (LRU-evicting others at `max_instances`) | any non-exempt request **wakes** a sleeping model |
| `is_sleeping` in props | present | present |
| SSE | `GET /models/sse` registered (§3.3) | not registered |

**How the plugin handles plain servers:**

1. **Status classification** (§5 step 3): an entry *without* a `status`
   field is treated as `loaded` — the model is loaded by construction —
   so props are fetched for it every poll (no 400 possible, §3.2).
   `includeUnloaded`/`disableUnloaded` are inert on plain servers (no
   unloaded entries exist).
2. **Capability modalities**: the router's `architecture.*` is only the
   *fallback* link in the mapping chain (§6.1); plain servers omit it,
   but props `modalities` — the first link — is always available there
   (loaded or sleeping), so a transient props failure degrades to the
   validated props cache, else `defaults`.
3. **`--ctx-size` guard** (§5 step 4): `status.args` is router-only; the
   cache-invalidation guard is inert when args are absent on both sides.
   A plain-server model swap changes the `/models` `id` (the model name),
   which the deregistration-eviction rule already handles: old id gone →
   cache entry dropped; new id → no cache entry.
4. **`time.released`**: `created` is list-build time in *both* modes — a
   display-only proxy (the server exposes no release-date data). `created`
   is Unix **seconds**; `Model.Info.time.released` is **milliseconds** —
   mapped as `e.created * 1000` (§6.1).
5. **Version scope**: the plugin requires a build with `GET /props`
   including `chat_template_caps` and the `/models` `data[]` list (all
   recent builds). A build without the caps object degrades cleanly:
   missing caps parse to `false` → no effort variants, and the tools
   capability falls to the option/default. A build before b11944 has the
   caps but not the effort fields (§3.2) → likewise no effort variants.

### 3.5 Basalt engine surface

Basalt is an OpenAI-compatible inference server. Its lazy-loading feature
is opt-in on the service; the profile handles the unloaded/failed states
when that feature produces them. Its routes and response shapes are a
distinct engine surface, normalized by the Basalt profile in
`src/engines/basalt.ts`:

- **Model list (`GET /models` and `GET /v1/models`).** `data[]` rows
  carry `id`, `created`, `owned_by: "basalt"`, `source`, `status.value`
  (`loaded`, `loading`, `unloaded`, or `failed`), `asleep`,
  `meta.n_ctx`, `context_length`, `architecture.input_modalities` /
  `output_modalities`, `reasoning.supported_efforts` /
  `reasoning.default_effort`, and optional `kv` and `basalt` objects.
  With lazy loading enabled, the list can contain unloaded rows alongside
  loaded ones; rows have no `args` array. A top-level duplicate `models`
  array is ignored (the parser reads `data[]` only, as with llama.cpp).
- **Detection.** Basalt rows are identified by `owned_by: "basalt"` or
  the presence of a `reasoning` object; with no marker the engine
  resolves to llama.cpp. `engine: "llamacpp"` or `"basalt"` overrides
  detection when a proxy strips markers or determinism is required. An
  empty list resolves to llama.cpp, and has nothing to publish until rows
  exist.
- **Status and sleep.** `asleep` is a separate flag from `status.value`:
  a model can be `loaded` and `asleep: true` (the engine process is alive
  with GPU state suspended). It is not an unloaded state. `failed` marks
  a failed load and is treated as unloaded-like by the model policy
  (`includeUnloaded` / `disableUnloaded`), while `loading` remains a
  transient selectable state.
- **Props (`GET /props?model=<id>`).** The response is llama.cpp-shaped
  (`default_generation_settings.n_ctx`, `total_slots`, `model_alias`,
  `chat_template`, `modalities`, `models_autoload`, `is_sleeping`,
  `chat_template_caps`, `model_path`, `build_info`, and a `basalt`
  object). The handler honors only the `model` query parameter; there is
  no `autoload` semantics. For an `unloaded` row (possible when lazy
  loading is enabled) it returns 200 with the model's metadata and **does
  not start a load**; in single-model mode an in-progress load can be
  waited on, so `loading` and `failed` rows skip the props call. `chat_template_caps` carries only
  `supports_tool_calls`, `supports_parallel_tool_calls`,
  `supports_reasoning_effort`, `supports_system_role`, and
  `supports_preserve_reasoning` — no `supports_tools` and no
  `reasoning_effort_levels`. The capability union (§6.1) maps
  `supports_tool_calls` onto tools; the template is dropped at the parse
  boundary exactly as for llama.cpp (§3.2).
- **Reasoning tiers.** `reasoning.supported_efforts` is ordered
  **highest first** and may include `"none"` for thinking off (for
  example `["xhigh", "high", "low", "none"]`). The list retains a
  normalized low-to-high effort set and an explicit off flag;
  `"none"` maps to the `no-think` variant rather than a separate effort
  id (§6.2). `reasoning.default_effort` is not used for mapping.
- **No SSE.** Basalt has no `/models/sse` route; a request there matches
  the model-retrieve path and returns a 404 JSON error. The engine
  profile marks SSE unsupported, so the plugin skips the attempt and its
  warning and relies on the `refreshMs` poll. Model-list and props calls
  support API-key auth via the provider record's existing `headers`.
- **Cache guard.** Status rows have no `args`, so the llama.cpp
  `--ctx-size` cache-invalidation guard is inert (null on both sides);
  fresh props are fetched for every loaded/unloaded entry on each poll,
  and eviction still follows id removal from `/models`.

## 4. Lifecycle (`src/index.ts`)

```
setup(ctx):
  1. resolve options: provider id → options (ctx.options ▸
     options.jsonc sibling ▸ built-ins); empty map → one error, inert return
  2. per provider: read the stored inventory (previous run's output —
     the seed source)
  3. register the provider transform: provision each provider record
     (package, activation, settings, headers) and set each provider's
     inventory from its seed source
  4. per provider: first refresh (regardless of outcome)
  5. per provider: open SSE where the resolved engine supports it
     (llama.cpp router only; no attempt for Basalt; 404/405 → disabled
     for that provider's life)
  6. per provider: start the safety-net poll timer
  7. on config reload / dispose: clear timers, close SSE
```

Ordering notes:

- **The transform is registered *before* the first refresh.** Transforms
  replay in order onto a fresh base on every registry rebuild, so the
  editor closure must read from the mutable `source.models` — and a
  mid-refresh publish must never race an unregistered transform. The
  registry therefore always has a (possibly empty or stale) inventory for
  each provider from the moment the plugin is active, and the provisioned
  record values are re-applied on every rebuild.
- **`ctx.storage` pre-seeding.** A restart shows each provider's previous
  inventory immediately even if the service is momentarily unreachable:
  the seed source is the stored `Model.Info[]` from the last run, not the
  network. (The first boot of a brand-new install, with nothing stored,
  has the startup race of §9.2 instead.)
- `source.models` and the inventory cache hold **mapped `Model.Info[]`**
  — never raw endpoint payloads — so restarts replay a ready-to-publish
  inventory and the jinja `chat_template` can never reach storage (§3.2).
  The props cache holds only the whitelisted scalar projection
  (booleans, numbers, the bounded effort-level name set) — never the
  template either (§8).
- **The provisioned record is defaults, not lock-in.** The plugin's
  transform runs before the internal transform that folds the user's own
  `providers` config (§7.1), and that fold wins per key on every rebuild —
  so a `providers.<id>` entry overrides any provisioned value, and a
  provider absent from both the options map and the config entry is
  unmanaged (no inventory, no provisioning).
- **Provider lookup is re-read on every poll and on every SSE
  connect.** The effective service URL (the record's `settings.baseURL`
  ▸ the `url` option) and the record's top-level `headers` come from the
  current provider record each time (§7.1) — a config edit takes effect
  on the next cycle with no plugin restart. If no URL can be read, the
  provider stays inert (no polling, no inventory writes) and the
  misconfiguration is logged once the missingness has persisted across a
  cycle (§9.1, §9.2). The refresh resolves the engine (`engine` option or
  auto-detection on the `/models` response) and stores it for the
  provider runtime; SSE uses that resolved engine capability.

Publishing is change-driven: the inventory is republished only when its
canonical hash changes (§5 step 6), then stored in `ctx.storage` and
announced via `ctx.provider.reload()`.

## 5. The refresh algorithm

One code path serves every trigger; the trigger only decides *when* it
runs.

1. **Model list.** `GET {baseURL}{modelsPath}` with an
   `AbortController` timeout (`timeoutMs`, default 5000). `baseURL` is
   the effective service URL — the provider record's `settings.baseURL`,
   falling back to the `url` option — **re-read from the current record
   on every poll** (§7.1). The record's top-level headers ride on every
   fetch the plugin makes (models list, props, SSE). The `engine` option
   (`auto` or an explicit engine) is passed to the parser; `auto`
   resolves from row markers on the response and becomes the runtime's
   active engine for this poll.
2. **Parse + filter** `data[]` (defensive: non-array/missing → the whole
   refresh fails, last-good kept, step 9), then drop entries whose id
   matches `excludeModels` (§7.2): an excluded id is treated as absent
   for the rest of the refresh — no props call, no props-cache entry (a
   stale one is evicted in step 4), and an alias targeting it is skipped
   with the target-absent warn (§6.3). The engine profile projects only
   its minimal fields: llama.cpp retains status/args, architecture, and
   `meta.n_ctx`; Basalt additionally normalizes list-level
   `reasoning.supported_efforts` into an effort-level set plus an off
   flag, retains `asleep`, and drops `kv`, the `basalt` card, `model_path`,
   `source`, and the duplicate top-level `models` array (§3.5).
3. **Props for eligible entries.** Eligibility is engine-aware:
   - **llama.cpp:** each entry whose `status.value` is `loaded` or
     `sleeping` — or that has **no `status` field at all** (plain
     single-instance server: loaded by construction, §3.4) — is fetched
     with `GET {rootURL}{propsPath}?model={id}&autoload=false` (same
     timeout; concurrency 2). With `propsForUnloaded: "autoload"`
     (§7.2), `unloaded` entries are fetched too — with `autoload=true`,
     which makes the router load them on demand (the documented eviction
     hazard, §3.2) — harmless on plain servers, whose params are
     ignored. Otherwise unloaded/downloaded/downloading/loading entries
     skip the call (no running child — the 400 would be deterministic).
   - **Basalt:** `loaded` and `unloaded` entries (the latter when the
     opt-in lazy-loading feature produces them) are fetched with
     `autoload=false` — the unloaded read is metadata-only and never
     triggers a load, so `propsForUnloaded` is not consulted — while
     `loading` and `failed` entries skip the call (single-model mode can
     wait on an in-progress load). No request uses `autoload=true`.

   Responses go through the whitelist parse (§3.2) → `ModelProps | null`.
   Any per-model failure → `null`; no retry within the poll; one warn
   logged as `status + error.message` only (§3.2). For llama.cpp the
   projection's `effortLevels` come straight from the response's
   `reasoning_effort_levels` (b11944 and later, §3.2) — empty on older
   builds or when the capability is off; Basalt instead keeps its
   effort tiers on the entry from the model list (§3.5, §6.2).
4. **Props cache** (option `propsCache`, default on). The persisted
   cache (`"props-cache"` in `ctx.storage`, shape
   `{ <model-id>: { at, props, ctxSize } }` where `props` is the
   whitelisted projection and `ctxSize` is the `--ctx-size` parsed from
   the entry's args at fetch time, null when absent) is merged with the
   fresh results:
   - **Write:** for each *fresh* id, update the entry when the projection
     content changed (compared ignoring `at`) or the recorded `ctxSize`
     differs from the current one — timestamps never cause storage churn,
     and an entry persisted before the `ctxSize` field existed picks the
     field up within one poll.
   - **Evict:** drop every entry whose id is absent from this poll's
     `/models` list (a deregistered preset leaves no residue).
   - **Invalidate:** drop an entry whose recorded `ctxSize` differs from
     the model's current parsed `--ctx-size` (the preset was repointed;
     treat as absent for this poll). The comparison is **arg-vs-arg,
     never `n_ctx`-vs-arg**: the runtime value legitimately differs from
     the arg without any repoint — the server pads the context up to a
     multiple of 256 (a 500000 arg arrives as `n_ctx` 500224), and
     `--parallel > 1` splits it per slot — so comparing the two would
     evict healthy entries on every poll and churn storage. Router-only
     input — the guard is **inert when `status.args` is absent** on both
     sides (plain llama.cpp servers, §3.4, and Basalt, whose rows have no
     args; there a model swap changes the id and eviction handles it).
     The guard is cheap and re-cached on the next load.
   - Persist to `ctx.storage` only when dirty. The pure merge/evict/
     validate helpers live in `props.ts` (unit-tested); the `ctx.storage`
     plumbing is in `index.ts`.
5. **Map.** Each entry → `Model.Info` via `map.ts` with props =
   **fresh ▸ validated cached entry ▸ `null`** and the active engine
   profile (§6), then append the resolved aliases (§6.3). Mapping is
   source-agnostic — it cannot tell fresh from cached (deliberate:
   option changes re-apply to cached values on the next poll).
6. **Hash.** `canonicalHash` over the per-model projection
   `[id, name, limit, capabilities, variants, enabled]` (array sorted by
   `id`), stable JSON stringify. The jinja template is gone by
   construction (dropped at the parse boundary, §3.2), so it can never
   enter the hash; cache `at`-timestamps are not part of the projection
   either.
7. **Change check.** If `hash === lastHash` → no-op: no registry rebuild,
   no storage write. The response's `created` timestamp and arg strings
   must not cause churn.
8. **Publish.** Update `source.models`, persist `{"inventory": { hash,
   models, at }}` to `ctx.storage`, and `ctx.provider.reload()`.
9. **Failure containment.** Any models-list fetch/parse failure → keep
   the current inventory, one warn (visible in the `opencode` server
   log). Per-model props failures never abort the refresh (§6.1
   fallbacks). An empty list is published only on a *successful* fetch of
   a genuinely empty list — never on a failed fetch.
10. **Triggers** (the algorithm is identical regardless of which fired):
    - **timer** — every `refreshMs` (always active);
    - **SSE event** (router mode, option `sse`, §3.4) — any event
      schedules a refresh; the event payload is used *only as a trigger,
      never as data* (the refresh re-fetches `/models` + props through
      the steps above). Coalescing: events while a refresh is in flight
      chain exactly one further rerun; events landing <1 s after the last
      completion are dropped (the inventory is fresh enough);
    - **SSE (re)connect** — the stream has no history (§3.4): the initial
      connect and every reconnect (backoff 1 s → 60 s) run one catch-up
      refresh.

    Plain llama.cpp servers (no `/models/sse` route), Basalt (engine
    profile marks SSE unsupported, so no attempt is made), and `sse:
    false` → timer only.

**Churn profile.** Rebuilds track actual state changes, not polls. For
llama.cpp, the load-side flip is the first poll that sees a preset
`loaded` with no cache entry — props succeed in that same poll, so the
auto-derived variants and props-derived modalities appear (one hash
change, one rebuild) and the cache is seeded. Sleep and full unload then
cause **no** inventory change: the cached projection yields the same
derived values, so the hash is stable (the cache also keeps props-only
details alive, e.g. the `video` input modality that the router's
`/models` `input_modalities` omits). Preset removal is one rebuild (the
entry disappears) plus the cache eviction from step 4. A plain-server
model swap (new GGUF → new id) is the same: one rebuild + eviction, then
the new id's first-load rebuild. For Basalt with its opt-in lazy loading
enabled, list-level reasoning tiers and props are available for loaded
and unloaded rows, so a load-state flip between `loaded` and `unloaded`
generally causes no inventory change once props and tiers are present;
list membership changes, capability/context changes, or a row
entering/leaving the `failed` policy state are the rebuild triggers.

## 6. Mapping to `Model.Info`

For each entry `e` with id `e.id`: props `p` = the **fresh** projection
for this poll, else the **validated cached** projection (§5 step 4), else
`null` (never-loaded, or evicted/invalidated preset); override
`o = options.overrides[e.id]`. "If props" below means fresh *or*
cached — mapping cannot tell the two apart, which is deliberate: option
changes (like `variantReasoningEfforts`) re-apply to cached values on the
next poll.

Construction is `{ ...Model.Info.default(providerID, Model.ID.make(id)),
… }` — the table's values spread over the schema's required defaults, so
any property left unset below keeps its `Model.Info.default()` value.

### 6.1 The derivation table

Every `Model.Info` property is either derived or explicitly left unset:

| Model.Info property | Value (derivation precedence) |
| --- | --- |
| `id` *(required)* | `e.id` — the `/models` entry id (router: canonical name / preset alias; plain: the loaded model's name) |
| `modelID` *(required)* | `e.id` (same as `id`); an alias entry uses the target's id instead (§6.3) |
| `providerID` *(required)* | the provider id this entry manages — the options map key (or the legacy flat form's `providerID` key, §7.2) |
| `name` *(required)* | `o.name` ?? prettified `e.id` — the endpoint exposes no display name. Prettify splits the id into words on `-` / `_` / whitespace runs (dots are kept — in model ids they mark version decimals like `3.8` or `1.5b`, never word breaks) and stylizes each word: parameter counts get an uppercase unit letter (`27b` → `27B`, `1.5b` → `1.5B`; an `a` prefix marks active MoE parameters, `a3b` → `A3B`) — `m`/`b`/`t` are the only unit letters, so context sizes (`128k`) and expert counts (`16e`) are not recognized and stay as-is; quant/precision tags render whole in their canonical all-caps form (`q4_k_m` → `Q4_K_M` — the tag's underscores are joiners inside the tag, not word breaks; shorthands like `q5xl` → `Q5XL`, `bf16` → `BF16`); words whose canonical form is not plain title case take their canonical stylization (format/precision abbreviations: `gguf` → `GGUF`, `it` → `IT`, `moe` → `MoE`; speculative-decoding method names: `dflash2` → `DFlash2`, `dspark` → `DSpark`, `eagle3` → `EAGLE3`, `lilicorr` → `LiLiCorr`, `mtp` → `MTP`) — model-family and organization names are deliberately not in that table (owner-defined and open-ended) and, like words whose canonical form is plain title case (`base`, `instruct`), fall to title case |
| `variants` *(required)* | `o.variants` ?? (if `autoVariants` && `p` → derive, §6.2) ?? `defaults.variants` ([]) — then `o.extraVariants` merged in (§6.3) |
| `time.released` *(required)* | `e.created * 1000` ?? 0 — `created` is Unix **seconds** and is list-build time in *both* modes, not a release date (§3.4); `time.released` is **milliseconds**. A display-only proxy |
| `cost` *(required)* | `[]` — local service, no cost model |
| `status` | `"active"` — the plugin never reports other states (unloaded is expressed via `enabled`, §6.4) |
| `enabled` | §6.4 (unloaded-model policy: `includeUnloaded` / `disableUnloaded`) |
| `limit.context` *(required)* | `o.limit.context` ?? `p.n_ctx` (if props) ?? `--ctx-size` parsed from `e.status.args` *(llama.cpp router-only link; skipped when absent — §3.4)* ?? `e.meta?.n_ctx` *(llama.cpp plain entries and Basalt entries always; llama.cpp router entries only while the child runs — reached when props are absent, where it beats the default)* ?? `defaults.limit.context` (160000). If both exist and disagree, props win outright — the server may pad the context up to a multiple of 256 or split it per slot under `--parallel`, so a divergence is expected, deterministic, and not actionable; **no warning is logged** for it (cached entries with a padded or per-slot `n_ctx` reach this link too — the §5 step 4 guard compares args to args and keeps such entries) |
| `limit.output` *(required)* | `o.limit.output` ?? `defaults.limit.output` (32768) — props `max_tokens`/`n_predict` are −1 (unlimited) and unusable |
| `capabilities.tools` | `o.capabilities?.tools` ?? `(p.caps.supports_tools \|\| p.caps.supports_tool_calls)` (if props; the parse boundary normalizes either tool-support flag into `caps.supports_tools` too) ?? `defaults.capabilities.tools` (true) |
| `capabilities.input` | `p.modalities` mapped (always `text`; `vision`→`image`, `video`→`video`, `audio`→`audio`) ?? `e.architecture.input_modalities` (validated subset of known media types) ?? `defaults.capabilities.input` (["text"]) |
| `capabilities.output` | `e.architecture.output_modalities` *(llama.cpp router and Basalt; plain llama.cpp servers fall through)* ?? `defaults.capabilities.output` (["text"]) — the supported services are text-output in practice |
| `settings` *(optional)* | **not set** — `/props` `default_generation_settings.params` is the *server-wide* sampling defaults, not a per-model authoritative limit (and its output-limit values are −1/unlimited); generation parameters stay under OpenCode's own model settings |
| `headers` *(optional)* | **not set** — the services expose no per-model auth; network-level auth belongs outside the provider |
| `body` *(optional)* | **not set** — a static per-model body would conflict with the per-variant `chat_template_kwargs` settings; nothing else to inject |
| `package` *(optional)* | **not set** — local service models have no package identity |
| `family` *(optional)* | **not set** — `/models` `architecture` is the modalities object only (no family string) and `Model.Family` is a branded value; parsing a family from the id prefix would be deployment-specific guessing |

### 6.2 Variant derivation

Derived when `autoVariants` is on and the engine profile supplies a
**variant source** for this entry; every emitted setting is a plain
constant built by the plugin — never taken from the template. The
profile decides where the source comes from:

- **llama.cpp:** props (fresh or cached) supply the source — effort
  levels from `chat_template_caps.reasoning_effort_levels` (b11944 and
  later, §3.2), gated on `caps.supports_reasoning_effort`, and the
  thinking-off signal from the bounded template presence check
  (`hasEnableThinking`). No props means no source, so those entries
  fall to `defaults.variants`. Older builds have no
  `reasoning_effort_levels` and the plugin performs no template
  analysis to recover it: those models get **no effort variants**,
  everything else unchanged (literal presence in the jinja is not
  support — a template can quote a level as a deprecated alias and
  *raise* on it, §3.2).
- **Basalt:** the model list supplies the source — the row's
  normalized `reasoning.effortLevels` (from `supported_efforts`,
  reversed from the service's highest-first order to lowest-first,
  deduplicated) and the off signal from an explicit `"none"` tier.
  The template text is never consulted for Basalt's `no-think`; with no
  list-level reasoning (or no `"none"` tier) there is no off variant,
  and props never override the list tiers. List-level tiers remain
  available whether or not props were fetched or cached.

**Effort variants:** one variant per level in the source's
lowest-to-highest order:

```jsonc
{ "id": <level>,
  "settings": { "chat_template_kwargs": { "enable_thinking": true,
                                          "reasoning_effort": <level> } } }
```

- **`variantReasoningEfforts`**, when set, further restricts the emitted
  set to that list (intersected with what the engine source reports).
- **`no-think` variant:** if `noThinkVariant` (default true) and the
  source advertises a thinking-off mode, append
  `{ "id": "no-think", "settings": { "chat_template_kwargs":
  { "enable_thinking": false } } }`. On Basalt `"none"` in
  `supported_efforts` maps here rather than to an effort id.
- **No source** (never-loaded llama.cpp preset, one evicted/invalidated
  per §5 step 4, or a Basalt row without list-level reasoning) →
  `defaults.variants` / []. Explicit `overrides[<id>].variants` always
  win and work in any load state and with or without a cache — that is
  how a curated variant set stays in effect while auto-derivation serves
  future presets.

For the Qwen3.8 template on a b11944-and-later llama.cpp service this
yields exactly `low / medium / xhigh / no-think`: the service reports
`reasoning_effort_levels: ["low", "medium", "xhigh"]` (`high` collapses
into `xhigh`) and `reasoning_effort_rejected: ["minimal", "max"]`. For a
Basalt list reporting `supported_efforts: ["xhigh", "high", "low",
"none"]`, it yields `low / high / xhigh / no-think`.

### 6.3 Aliases and additive variants

Options `aliases` and `extraVariants`:

- **Aliases** — discovered ids are *never renamed* (existing selectors
  keep working); instead `aliases` publishes *additional* catalog entries
  for the same model, using OpenCode's native `id` ≠ `modelID` mechanism
  (§2.3). For each alias whose target exists in the current `/models`
  list, the target's mapped entry is re-emitted with `id` = alias key and
  `modelID` = target id — OpenCode sends the target id to the service.
  The alias **inherits the target's props-derived values** (the same
  projection is reused — no extra `/props` calls, no wake-side-effect
  change), then alias-level `name` / `limit` / `capabilities` /
  `variants` / `extraVariants` / `disabled` apply with the same
  precedence as `overrides`; an alias inherits the target's *effective*
  `enabled` (including the unloaded policy) unless overridden. An alias
  whose target is absent this poll — or *hidden* by `includeUnloaded:
  false` — is skipped (one warn); a key equal to a discovered id (or a
  duplicate alias key) is rejected (one error, alias skipped). An alias
  disappears automatically on the poll its target leaves the list, and
  alias entries enter the churn hash (§5 step 6) like any other entry.
  Works across engines and server modes (a plain llama.cpp server's
  single model can be aliased too).
- **`extraVariants`** — the additive complement of `variants` (which
  *replaces* the derived set): base set = explicit `variants` if present,
  else the auto-derived set; `extraVariants` (variant entry shape
  `{ id, settings?, headers?, body? }`) is merged in, **replacing a
  same-`id` base entry** (OpenCode's catalog semantics for same-id
  variants) or appending otherwise — so the derived
  `low/medium/xhigh/no-think` stays intact while a custom
  `{ id: "turbo", … }` is added. Accepted in both `overrides[<id>]` and
  alias entries.

### 6.4 Unloaded-model policy

Each engine profile defines which entries count as unloaded-like for the
model policy; `includeUnloaded` and `disableUnloaded` apply to those
entries. `includeUnloaded: true` is the default — all models selectable.
An engine with on-demand loading (`models_autoload: true` on a llama.cpp
router; Basalt with its opt-in lazy loading enabled) can serve unloaded
entries when a chat requests it, so hiding them would lose real models.
Basalt's lazy loading is a server-side opt-in, not assumed by the
plugin: when it is off no unloaded rows arise, and when it is on the
default keeps them selectable. Operators who
prefer strict behavior set `disableUnloaded: true` (visible but
`enabled: false`; wins over `includeUnloaded: false`) or
`includeUnloaded: false` (hidden; the entry is dropped and aliases
targeting it are skipped, §6.3).

- **llama.cpp:** `status.value === "unloaded"` is the policy state.
  Transient statuses (`loading`, `downloading`, `downloaded`) are not
  "unloaded" — they stay selectable. Plain single-instance entries have
  no status and never count as unloaded, so the option is inert there.
- **Basalt:** `status.value === "unloaded"` and `status.value ===
  "failed"` are the policy state. `loading` stays transient and
  selectable. `asleep` is a separate boolean independent of load status —
  a `loaded` row with `asleep: true` remains loaded and is not governed
  by this policy.

The sleep nuance for llama.cpp: with `--sleep-idle-seconds N`, a model
that went idle stays `sleeping` for N seconds — still "running" for
`/props` purposes (the router child answers; a plain server serves
cached props) — so its props stay *fresh* through the sleep window.
After a full unload (or LRU eviction) the persisted props cache (§8)
keeps the last derived values, so load-state changes are invisible in
the inventory: only preset removal (cache eviction) or repointing (cache
invalidation) changes what an unloaded model presents. For Basalt,
unloaded rows (present when lazy loading is enabled) fetch props as a
metadata-only read (§3.5, §5 step 3), so derived limits/capabilities stay
fresh while loaded or unloaded; the props cache still supplies a fallback
when a props fetch fails.

## 7. Configuration

### 7.1 The service URL is an option

The `url` option (§7.2) is the service's base URL. The root form (no
trailing `/v1`) is canonical — both engines serve `/props` at the root
(and llama.cpp serves `/models/sse` there) — and a trailing `/v1` is
tolerated and stripped for those endpoints. A `providers.<id>` config entry's `settings.baseURL` wins over
the option when present, and with neither present the provider is inert
(§9.1).

The provisioned `settings.baseURL` is normalized to an OpenAI-style
`/v1` base (the `url` option with `/v1` appended when absent): the
OpenAI-compatible package appends `/chat/completions` to it, and both
engines serve their OpenAI routes under `/v1` — Basalt's root
`/chat/completions` is a 404. A user config entry that overrides
`settings.baseURL` is taken as written, so it carries `/v1` too.

**Provisioning.** The provider needs no `providers.<id>` entry at all:
the plugin's transform (§2.3) writes one into the provider registry —
the OpenAI-compatible AI-SDK package, an `enabled` activation, and the
OpenAI-style `settings.baseURL` / top-level `headers` the options supply —
so OpenCode can chat with the service without any user configuration.
Both the plugin's own requests and OpenCode's chat requests then use the
same record: one source of truth, with the user's own config able to
override any of it. The plugin reads that `/v1` base for the model list
(both engines serve `/v1/models`) and strips the trailing `/v1` for root
endpoints (`/props`, `/models/sse`).

Mechanics (verified against the pinned `@opencode/plugin` types and the
opencode core):

- The provider registry rebuilds its state by replaying **every**
  registered transform, in registration order, onto a fresh base. The
  plugin is activated in the plugin stage that runs *before* the
  internal stage containing the transform that folds the user's own
  `providers` config, so on every rebuild the provisioned values are
  applied first and the user config on top of them. The fold merges per
  key — `settings` per leaf, `headers` per header key — and a config
  value always wins.
- The editor rewrites the record's `package` through the core's native
  package table on every `update`: `aisdk:@ai-sdk/openai-compatible`
  becomes the bundled `@opencode/ai/providers/openai-compatible` package,
  and the record gains `settings.provider` (the provider id) so the
  compatible package reports the provider's own identity instead of the
  generic `openai-compatible` name. A provisioned record is therefore
  `{ package: "@opencode/ai/providers/openai-compatible",
  activation: "enabled", settings: { baseURL, provider }, headers }`.
- The plugin reads the *result*: `ctx.provider.get({ providerID })`
  (re-read on every poll and on every SSE connect, §4) returns the record
  after the fold. The effective URL is the record's `settings.baseURL`
  first — in steady state that is the post-fold value, so a config entry
  wins — falling back to the `url` option. The record's top-level
  `headers` are sent on every plugin request (models list, props, and
  SSE where the engine supports it — all of which the API-key middleware
  covers, §3.3), and they ride on OpenCode's chat requests through the
  same record.
- A managed provider must not configure `discovery`: OpenCode's internal
  gateway-discovery transform runs after the plugin's provider transform
  and replaces each listed model's name, capabilities, and variants with
  its own list values, and re-adds ids the plugin filtered out. The
  plugin already supplies that provider's inventory (§1).

**Startup window.** The activation stages are not strictly ordered
against the plugin's first record read: on a brand-new install — and
again on a config reload, where the re-activation re-runs `setup` before
the internal transforms re-register — the first read can predate the
config fold. With a `url` option the window is unobservable (the URL is
available from the first read); with a config-entry URL the first cycle
can see no URL, and the missing-URL error fires only once the missingness
has persisted across a cycle (§9.1, §9.2) — a benign race stays silent,
a real misconfiguration logs exactly one line.

### 7.2 The option set

The options object maps **provider id → per-provider options**: a bare
string value is shorthand for `{ "url": "…" }`, and one plugin entry
manages every provider in the map. An options object with a string
`providerID` key is the legacy flat form — one provider's options, named
by that key — and is still accepted; the detection is per source, so a
legacy `options.jsonc` and a map-form `ctx.options` (or vice versa)
resolve independently. A map that literally names a provider
`providerID` is ambiguous and reads as the legacy form (the legacy read
wins).

Resolution order, per provider and per key (shallow): `ctx.options`
(the object-form `plugins` entry) ▸ an `options.jsonc` sibling of
`src/index.ts` (checkouts only — npm installs ship none; copy
[`options.example.jsonc`](../options.example.jsonc)) ▸ built-in defaults.
The sibling file is parsed with a tiny string-aware JSONC stripper
(comments, trailing commas) — no dependency.

Invalid values for a key fall back to the next source (no throw), except
a malformed JSONC file, which is logged and skipped (re-resolved without
it). A few keys merge per leaf instead of per key, because a partial user
entry must not clobber the other source's sub-values: `headers` (per
header key, ctx ▸ file), `defaults` (built-in ▸ file ▸ ctx, per leaf),
`overrides` (per model id, then per field) — and `aliases` per alias key.

The full option set — every key, its type, default, and what it does —
is documented in [`options.example.jsonc`](../options.example.jsonc) and
the [README](../README.md). The keys with real semantics behind them
(all per provider):

- `url` — the service's base URL; the provisioned provider record's
  `settings.baseURL` normalizes it to end in `/v1` for OpenAI-compatible
  chat (§7.1). A `providers.<id>` config entry's `settings.baseURL` wins
  over it (include `/v1` there for chat), and with neither present the
  provider is inert (§7.1).
- `engine` — `"auto"` (default) resolves the engine per response from
  the `/models` row markers (Basalt rows carry `owned_by: "basalt"` or
  a `reasoning` object; otherwise llama.cpp). `"llamacpp"` or `"basalt"`
  forces one adapter — useful when a proxy strips markers or
  determinism is required (§3.5).
- `headers` — sent on the plugin's own requests and, via the provisioned
  record, on OpenCode's chat requests too (§7.1).
- `sse` / `refreshMs` — the trigger pair: with SSE active on a
  llama.cpp router, events drive refreshes and the poll is the
  staleness-bounding safety net (the stream has no keepalive, §3.3); on
  plain llama.cpp servers, Basalt (no SSE endpoint), or with `sse: false`
  the poll is the sole trigger. Raise `refreshMs` to cut steady-state
  traffic once SSE is proven on a network.
- `propsForUnloaded` — llama.cpp routers only. `"never"` (default) keeps
  the plugin read-only; `"autoload"` makes the router load unloaded
  presets for their props, which can LRU-evict the active model at
  `max_instances` — use only knowingly (§3.2). Basalt fetches props for
  loaded and unloaded rows as a metadata-only read with autoload off
  regardless of this option (§3.5).
- `propsCache` — persistence of the last-known props projection so
  unloaded models keep their derived values (§8); `false` sends them
  back to defaults on every poll.
- `excludeModels` — a JS regex source matched against the discovered
  model id (`.test` semantics, no anchors added); `null` disables the
  filter. Matching entries are excluded from the inventory entirely: no
  props call, no props-cache entry, and an alias targeting one is
  skipped (§5 step 2). The default `^models--` hides the ids the
  router's models-directory scan assigns to models it discovers outside
  the preset file (§3.1): the scan registers a subdirectory under its
  own name, and the Hugging Face cache layout names those
  `models--<org>--<repo>`.
- `autoVariants` / `variantReasoningEfforts` / `noThinkVariant` — the
  variant-derivation knobs of §6.2 (engine source per profile: llama.cpp
  props fields, Basalt list-level tiers).

### 7.3 Installation mechanics

The plugin loads from an explicit `plugins` entry only — never from a
discovery path (a directory under a `plugins/` discovery dir would load
twice: once by discovery, once by the entry). The object-form entry is
what delivers `ctx.options`; a bare entry leaves the options map empty,
so the plugin logs one error and stays inert (§9.1). Install paths: npm
spec (`llama-sync`), git spec (`github:mattzink/llama-sync`), or a local
directory path (development). The repository root is deliberately kept
**outside** any discovery path.

## 8. Persistence and change detection

`ctx.storage` (durable JSON, scoped to this plugin) holds two rows
**per provider**, keyed `"<row>:<providerID>"`:

| Key | Shape | Written |
| --- | --- | --- |
| `"inventory:<providerID>"` | `{ hash, models: Model.Info[], at }` — the *mapped* inventory | only on a publish (hash change, §5 step 8) |
| `"props-cache:<providerID>"` | `{ <model-id>: { at, props: ModelProps } }` — the whitelisted projection | only when dirty (§5 step 4) |

Pre-map installs stored the rows under the bare keys `"inventory"` /
`"props-cache"`; after the upgrade those rows persist untouched — the
plugin reads only the namespaced keys, so an old install's stored
inventory is not re-seeded and the first post-upgrade refresh republishes
from the live service.

**Inventory (last-good semantics).** On startup the stored inventory is
the seed source for the transform — a restart shows the previous models
immediately even if the service is down, mirroring OpenCode's built-in
discovery keeping the last successful inventory during a temporary
outage. A fetch failure never blanks it (§9.1), and an empty list is
published only when the service genuinely reports none.

**Props cache.** Per-model last-known projections so a currently
unloaded model still carries its previously derived limits,
capabilities, modalities, and variants (§6.4). Fresh props always win;
entries are evicted when the id disappears from `/models` and invalidated
when the cached `n_ctx` no longer matches the model's `--ctx-size` arg
(preset repointed; inert on Basalt rows, which carry no args) — the cache
can never grow unbounded. The serialized cache contains only scalars:
numbers, booleans, and the bounded
effort-level name set — never the template (§3.2).

**Canonical hash.** Change detection is `sha256(stableStringify(sorted
per-model projections))` over `[id, name, limit, capabilities,
variants, enabled]` — the structural state of the inventory and
nothing else. `name` is in the projection even though the mapping
derives it from `id` (§6.1): when the derivation itself changes — a
prettify-rule update across a plugin version, or a per-model name
override added to the options — only the names move, and on a static
service nothing else would flip the hash. Entries sort by `id`,
variant arrays sort by variant `id`, modality arrays sort, and object
keys stringify sorted, so the hash is stable across order jitter; it
is sensitive to exactly the changes a user can see (a model
added/removed, a name changed, a limit or capability moved, a variant
added/removed, an enabled flip). The jinja template is dropped at the
parse boundary (§3.2), so it cannot enter the hash; cache `at`
timestamps are not part of the projection, so they cannot cause churn.
A hash-equal refresh is a no-op: no rebuild, no storage write, no log.

## 9. Error handling and degradation

### 9.1 The principle

**The plugin never throws out of `setup(ctx)`, and it never blanks the
inventory.** Every failure path logs and degrades:

| Failure | Behavior |
| --- | --- |
| options map empty (no providers configured anywhere) | one error log; the plugin stays inert (no runtimes at all) |
| no service URL for a provider (no `url` option, no `settings.baseURL` in the record) | one error log **after the missingness persists across a cycle** (the config fold can lag the first read, §9.2); that provider stays inert until a URL appears |
| `options.jsonc` malformed | one error log; options re-resolved from `ctx.options` + built-ins |
| invalid option value (any key) | silent fallback to the next source (no log, no throw) |
| `GET /models` fails (network, timeout, HTTP, bad shape) | one warn; last-good inventory kept; never publishes an empty list on a failed fetch |
| per-model `GET /props` fails | `null` for that model; the §6.1 fallback chain (cache → args/meta → defaults) applies; never aborts the refresh; logged as `HTTP <status>: <error.message>` only (§3.2) |
| `ctx.storage` get/set fails | one warn; the in-memory state continues (degraded to no persistence for that operation) |
| SSE connect 404/405 | one warn; SSE disabled for that provider's life (polling continues); engines with `supportsSse: false` (Basalt) make no attempt and log nothing |
| SSE connect/transient failure | one warn; retry with backoff 1 s → 60 s |
| SSE stream end (clean or error) | one warn; reconnect with backoff + catch-up refresh |
| refresh throws (unexpected) | one error log; in-flight state reset; the next trigger retries |

### 9.2 Startup and re-activation

Plugin `setup` is not run at process start: the supervisor activates it
when the provider/model registry is first resolved, in practice on the
first request that touches provider or model data. A freshly started
service can therefore be silent for a while, and the inert pass plus
recovery below can appear only after the first API traffic. The
activation stages are not strictly ordered against the plugin's first
record read: the user's `providers` config is folded onto the records by
a later internal stage (§7.1), so on a brand-new install — and again on
a config reload, where the re-activation re-runs `setup` before the
internal transforms re-register — the first read can predate the fold.
With a `url` option the window is unobservable (the URL is available from
the first read); with a config-entry URL the first cycle can see no URL,
and the plugin treats a missing URL as a misconfiguration only once it
has persisted across a cycle (§9.1) — a benign race stays silent, a real
one logs exactly one line. The SSE connect that finds no URL retries
silently (the stream never opened, so there is nothing to report).
Recovery otherwise comes within ~1 s via the SSE-retry catch-up refresh
(plain servers: the first `refreshMs` poll). With a stored inventory,
the models are seeded from storage at t = 0 regardless — the pre-seed is
what makes a restart show the inventory immediately.

Activation is per Location, not per process: the supervisor instantiates
the plugin once for every live Location the service has opened (one per
working directory; `ctx.location.directory`), and each instantiation is
a full runtime — its own seed load, first refresh, SSE connection
(§3.3), and safety-net poll. Every per-runtime behavior therefore
multiplies by the number of live Locations: N streams to the same
service, each on its own idle-close cadence (§3.3), N poll loops
issuing N × the `GET /models` traffic, and one log line per runtime per
event. opencode assigns no per-instance identifier: a plugin's registry
identity is its `id` (the `Plugin.define` string, shared by every
runtime) plus a `revision` that versions it across activations (a
content hash for config entries, a constant for host-contributed
plugins), and the Location is the only thing that distinguishes two
live instances of the same plugin — the registry's list API is scoped
per Location to begin with. The load log line (§9.4) carries the
Location directory, which is what makes the multiplicity countable in
the log.

The supervisor loads plugins in the background, and the server answers
provider/model endpoints without waiting for activation: right after
startup those endpoints respond with whatever has loaded, so the
inventory can be empty or partial until the first refresh publishes
it. Long-lived clients reconcile on the `model.updated` event that
`ctx.provider.reload()` emits on every republish; one-shot clients
should wait on their side — poll the endpoint until the entry they
need appears (the e2e readiness check, testing.md §3.1, does exactly
this).

The opencode supervisor takes an index-aligned prefix diff of the
`plugins` array: **any** edit to it — including one that merely shifts an
existing entry's index — re-activates the plugin (full teardown +
`setup`). Provider-section edits (e.g. `baseURL`) re-activate it too:
the new `setup` reads the new provider for both the refresh and the SSE
connection.

The supervisor also keys loaded packages by entry target, so **multiple
`plugins` entries for the same package collapse to one**: the last
entry's options win, and the earlier entries are never activated —
their `setup` never runs and they leave no log lines at all. The map
form (§7.2) makes a second entry unnecessary — a second provider is a
second key in the same entry — but the collapse itself remains: a
second `llama-sync` entry in the same `plugins` array is silently
ineffective.

### 9.3 Stream lifetime

The router sends nothing on an idle stream (§3.3), client HTTP stacks —
and some middleboxes — close idle connections after a few minutes, and
a silent network drop is undetectable from the stream. All of it
converges on the same design: SSE is a change detector, never a data
source (§3.3). A close produces one warning, a backoff reconnect (1 s →
60 s), and an immediate catch-up refresh; the `refreshMs` poll runs
unconditionally as the backstop. **Worst-case staleness is one poll
interval**, regardless of what happens to the stream.

### 9.4 Logging

All plugin log lines are `console.log`/`console.warn`/`console.error`
tagged `[llama-sync]`; per-provider lines carry the provider id after the tag
(`[llama-sync] gpuz: …`), and plugin-level lines (the load line, the
empty-options-map error) carry no id. In a directly started
`opencode serve --print-logs` they appear in the service log as raw,
untimestamped stdout lines interleaved with the structured lines (grep
`\[llama-sync\]`).

The routine lines are lifecycle markers, one per runtime per
occurrence: `loaded at <location>: N cached model entries` at each
activation (N = the stored inventory seeded into the transform, §9.2),
`SSE connected` after every successful open (first open and each
reconnect), the one `SSE stream closed; reconnecting` warning per close
cycle (§9.3), and `published N model(s)` on each republish. Between
them a healthy run is silent: hash-equal refreshes publish nothing, a
live stream emits nothing, and the safety-net poll logs nothing.
Failure text is bounded by construction — HTTP status plus
`error.message` only (§3.2) — so a server response can never dump a
payload (or a template) into the log.

## 10. References

**llama.cpp** (b11277, commit `eae11d221`; the structured effort fields
against the b11944 line)

- Server source: `tools/server/server-models.cpp` (router model manager,
  `/props` proxy, `notify_sse` sites), `server-context.cpp` (plain
  `/props` handler, sleep exemption), `server.cpp` (route tables),
  `common/preset.cpp` (the models-directory scan: subdirectories are
  registered under their own names, §3.1), `common/hf-cache.cpp` (the
  `models--<org>--<repo>` cache-directory prefix, §3.1)
- Server README: sleeping on idle, `--sse-ping-interval`, `--api-key`
- b11944 and later: `reasoning_effort_levels` and
  `reasoning_effort_rejected` in `chat_template_caps`
  (`common/jinja/caps.cpp`, the server-side render probe at
  template-parse time; server README, `/props` section)

**OpenCode**

- V2 docs (plugins guide, providers guide, models → aliases/variants):
  [opencode.ai/v2/docs](https://opencode.ai/v2/docs)
- [`@opencode/plugin`](https://www.npmjs.com/package/@opencode/plugin)
  SDK (pinned `2.6.7`) — the type definitions are the authoritative
  plugin API contract
- [`anomalyco/opencode`](https://github.com/anomalyco/opencode) v2.6.7
  source — the plugin loader (`Host.resolve`, local-directory entry
  resolution) and the plugin supervisor (background activation,
  version-following entries' self-update)

**npm**

- [`llama-sync`](https://www.npmjs.com/package/llama-sync) — the
  published package
- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) —
  the CI publish mechanism (README → Publishing)
