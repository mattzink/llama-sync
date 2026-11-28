# Design

This document describes how `llama-sync` works **today**: its purpose,
architecture, the llama.cpp service surface it consumes (in both server
modes), the refresh algorithm, the mapping to `Model.Info`, configuration,
and its error, recovery, and persistence behavior. It reflects the current
implementation in `src/`.

For installation and options, see the [README](../README.md) and
[`options.example.jsonc`](../options.example.jsonc); for testing (unit,
static, live verification), see [`testing.md`](testing.md); for candidate
future work, see [`futures.md`](futures.md).

## 1. Purpose

`llama-sync` is an **OpenCode V2 plugin** that keeps a **live model
inventory** for a custom OpenAI-compatible provider backed by a llama.cpp
service (`llama-server`, or its router mode with multiple presets). It
watches the service's management endpoints — `GET /models` for the list,
`GET /props` for per-model knowledge, and the router's `GET /models/sse`
stream for change notification where present — and publishes the models to
OpenCode's provider registry with correct limits, capabilities, and
thinking/reasoning **variants**, so that models never have to be listed by
hand in `opencode.jsonc`.

OpenCode has built-in model discovery only for **Ollama**, **LM Studio**,
and **vLLM**; for any other OpenAI-compatible runtime its documentation
prescribes the custom-provider recipe with explicitly listed models. A
plugin is the correct mechanism for llama.cpp.

**Support scope:** any recent llama.cpp server (the b11277 generation —
the builds that serve `GET /props` including `chat_template_caps`) in
either mode — **router mode** (multiple presets, each a child
`llama-server` process) or **plain single-instance `llama-server`** (one
model, no `status` enrichment). The compatibility matrix and the fallback
chain for every router-only field are in [§3.5](#35-router-vs-plain-single-instance).

What OpenCode gets:

- **Dynamic inventory** — the managed provider's model list is fetched
  from `GET {baseURL}/models` at plugin load and refreshed on service
  events and by a periodic safety-net poll while the OpenCode service runs.
- **No restart to see changes** — adding or removing a model on the
  service (a router preset; on a plain server, swapping the model file)
  appears in or disappears from OpenCode's model list within one refresh
  cycle.
- **Per-model config out of `opencode.jsonc`** — display names, limits,
  capabilities, and variants live in versioned plugin options, not the
  global config.
- **Template-derived model knowledge** — per-model capability flags,
  context limit, modalities, and thinking/reasoning variants are derived
  from `GET /props` (and, once per template, a no-inference render
  probe), and the last-known projection is **persisted** so a model that
  is currently unloaded still carries its previously derived values
  ([§8](#8-persistence-and-change-detection)).

The plugin is **read-only by default**: it never causes a model to load
(props are fetched only for `loaded`/`sleeping` models, always with
`autoload=false`), it never publishes an empty list on a failed fetch, and
it never throws out of `setup(ctx)` — the OpenCode server keeps running in
every failure mode.

**Non-goals:** no model load/unload control (no `POST /models/load` /
`POST /models/unload`); no multi-service configuration in one plugin entry
(one entry manages one `providerID`; a second provider takes a second
`plugins` entry); no auth of its own (the plugin's own requests reuse the
provider entry's top-level `headers` when present,
[§7.1](#71-the-service-url-is-not-an-option)); no TUI extension; no V1
compatibility; no changes to the provider's chat runtime or package — the
plugin manages the *inventory*, not request behavior; no retention of the
`/props` jinja `chat_template` ([§3.2](#32-get-props--per-model-properties)).

## 2. Architecture

### 2.1 Repository layout

```text
llama-sync/
├── mise.toml                   # dev tooling: node 26; pnpm adopted from
│                               #   package.json `packageManager`;
│                               #   node_modules/.bin on PATH; `setup` task
├── package.json                # name: llama-sync, type: module,
│                               #   exports { ".": "./src/index.ts" },
│                               #   packageManager: pnpm@12.4.2,
│                               #   deps: { "@opencode/plugin": "^2.0.20" }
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
│   └── publish.yml             # npm publish on push to main (trusted publishing)
└── src/
    ├── index.ts                # Plugin.define entry: lifecycle, refresh loop,
    │                           #   SSE connection, ctx.storage plumbing
    ├── discover.ts             # fetch + defensive parse of GET /models (pure)
    ├── props.ts                # fetch + whitelist parse of GET /props (drops
    │                           #   jinja; template digest + static candidates);
    │                           #   pure props-cache merge/evict/validate helpers
    ├── probe.ts                # POST /apply-template effort probe: fetch + pure
    │                           #   render classification (mapped / default-alias
    │                           #   / rejected)
    ├── sse.ts                  # SSE frame parser, event validation, coalescing
    │                           #   scheduler, backoff schedule (pure); the live
    │                           #   connection lives in index.ts
    ├── map.ts                  # (entry, props, options) → Model.Info (pure)
    ├── options.ts              # option resolution: ctx.options ▸ options.jsonc
    │                           #   ▸ built-in defaults (pure)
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
| `src/index.ts` | `Plugin.define` entry: option resolution, seed load, transform registration, the refresh loop, the live SSE connection, `ctx.storage` plumbing, cleanup on dispose | the **only** module that touches `ctx` |
| `src/discover.ts` | `GET {baseURL}{modelsPath}` fetch + defensive parse into the minimal `ModelEntry` projection; the shared bounded `fetchHttp` helper; `--ctx-size` extraction; status classification and the props-call gate | pure (fetch injected) |
| `src/props.ts` | `GET {rootURL}{propsPath}` fetch + **whitelist parse** into the `ModelProps` projection (the jinja template never survives); static reasoning-effort candidate extraction; the props-cache merge/evict/validate helpers; `shouldProbe` / `resolveEffort` | pure (fetch injected) |
| `src/probe.ts` | `POST {rootURL}/apply-template` behavioral effort probe (no inference): fetch + pure render classification (`mapped` / `default-alias` / `rejected`) and emission labeling | pure (fetch injected) |
| `src/sse.ts` | SSE frame parser, event validation, burst-coalescing scheduler (`createScheduler`), reconnect backoff schedule, connect-outcome classification (404/405 → disabled) | pure |
| `src/map.ts` | `buildInventory`: each `ModelEntry` (+ props projection + options) → `Model.Info` via the derivation chain of [§6](#6-mapping-to-modelinfo); aliases; `selectProps` (fresh ▸ cached ▸ null) | pure |
| `src/options.ts` | `resolveOptions`: `ctx.options` ▸ `options.jsonc` sibling ▸ built-in defaults, per top-level key, with validation and non-throwing fallbacks; the tiny JSONC stripper | pure |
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
- `ctx.provider.transform(editor => editor.models.set(providerID,
  models))` — *replaces* the provider's inventory; transforms replay in
  order onto a fresh value on every registry rebuild, so the callback
  reads from a mutable closure-held source.
- `ctx.provider.reload()` — republishes after the captured source changed.
- `ctx.provider.get({ providerID })` — the target provider's own
  `settings.baseURL` and top-level `headers`; the source of the service
  URL *and* auth headers for the plugin's own requests ([§7.1](#71-the-service-url-is-not-an-option)).
- `ctx.storage.get/set` — durable JSON scoped to the plugin: the last-good
  inventory (`"inventory"`) and the props cache (`"props-cache"`).
- `ctx.options` — plugin options from the object-form `plugins` entry.
- Model construction: `{ ...Model.Info.default(providerID,
  Model.ID.make(id)), … }` with the `Provider.ID` / `Model.ID` branded
  constructors; aliasing uses OpenCode's native mechanism — `id` is the
  selectable catalog reference, `modelID` is what is sent to the provider
  (the two may deliberately differ).

### 2.4 Lifecycle at a glance

```mermaid
flowchart TD
    A["setup(ctx)"] --> B["resolve options"]
    B --> C["load stored inventory<br/>(seed source, may be empty)"]
    C --> D["register provider transform<br/>(models.set, closure-held source)"]
    D --> E["first refresh"]
    E --> F["open SSE (router only;<br/>404/405 → disabled for life)"]
    F --> G["start safety-net poll timer"]
    G --> H{"refresh trigger:<br/>timer · SSE event · SSE (re)connect"}
    H --> I["GET /models → entries"]
    I --> J["GET /props per running entry<br/>(concurrency 2; whitelist parse)"]
    J --> K["effort probe where due<br/>(once per template digest)"]
    K --> L["props cache: merge, evict, validate"]
    L --> M["map → Model.Info[]<br/>(fresh ▸ cached ▸ null ▸ defaults)"]
    M --> N{"canonical hash<br/>changed?"}
    N -- no --> O["no-op (no rebuild, no storage write)"]
    N -- yes --> P["store inventory + props cache,<br/>provider.reload()"]
    P --> H
    H --> Q["dispose: clear timer, close SSE"]
```

## 3. The llama.cpp service surface

Everything below is source-verified for llama.cpp **b11277** (commit
`eae11d221`) in both server modes, and against the `@opencode/plugin`
type definitions (the authoritative plugin API contract). Where a fact
differs by mode, the difference is marked; [§3.5](#35-router-vs-plain-single-instance)
collects the full matrix and the plugin's fallback for every router-only
field.

### 3.1 `GET /models` — the inventory list

`GET {baseURL}{modelsPath}` (and the identical `GET /v1/models` — both
routes are registered) returns an OpenAI-compatible list enriched with
llama.cpp details. The shape below is **router mode**; a plain
single-instance server returns a leaner entry (no `status`, no
`architecture`; `meta` present — the plugin parses both, §3.5):

```jsonc
{ "data": [ {
  "id": "qwen3.8-27b-q5xl-dflash2",
  "aliases": [], "tags": [], "object": "model", "owned_by": "llamacpp",
  "created": 1790794860,      // list-build time (Unix seconds), not a release
                              // date — all entries share one value, and it
                              // changes on every router restart (§3.5)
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

The parser retains a **minimal projection** (`ModelEntry`): `id`,
`aliases`, `tags`, `created`, `status{value, args}` (router-only),
`architecture` (router-only), and `meta.n_ctx` only. The response is
**verbose** — full llama-server argv plus the TOML preset per model — and
nothing past that projection survives the parse boundary: no preset text,
no args beyond `--ctx-size` extraction, so they can never reach storage,
logs, or the hash.

Useful derived data per entry (the fields are **router-only**; on a plain
server they are absent and the derivation chain falls through, §3.5):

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
response (§3.5). The fixed query string works unchanged against both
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
    "supports_typed_content": true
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
no-`status` entries as loaded (§3.5, §5 step 3).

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
  `n_ctx`, the nine `chat_template_caps` booleans, the three `modalities`
  booleans, `is_sleeping`, the bounded template signals of
  [§6.2](#62-variant-derivation), and the template's **sha256 digest**
  (a 64-hex hash used to detect template changes — not template text) —
  and discards every other field, including `chat_template` and
  `media_marker`, so template text can never reach `ctx.storage`, logs,
  `Model.Info`, or an error message. This also keeps storage small
  (no ~10 KB blob per model in the inventory).
- Template-derived signals are computed **in place** as bounded pattern
  reads (substring `enable_thinking`; the static candidate extraction of
  §6.2; the sha256 digest) — the template is never stringified or
  retained anywhere.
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
  while loaded; cross-checked against `--ctx-size` in `status.args` — on
  mismatch the plugin warns and props win, [§6.1](#61-the-derivation-table));
- `chat_template_caps.supports_tools` → `capabilities.tools`;
- `chat_template_caps.supports_reasoning_effort` → gate for
  effort-variant derivation (§6.2);
- `enable_thinking` present in the template → `no-think` variant (§6.2);
- `modalities.{vision,video,audio}` → `capabilities.input` (finer than
  the `/models` `input_modalities`; distinguishes video);
- `is_sleeping` (universal field) — a cross-check of the router's
  `status.value: "sleeping"`, the *only* load-state signal on plain
  servers, and the **probe gate** of §6.2: `POST /apply-template` is
  *not* exempt from wake, and a behavioral probe must never reload a
  sleeping model.

**The supported reasoning-effort level set** has no structured field, and
literal presence in the jinja is not support (the Qwen3.8 template quotes
`'high'` only as a **deprecated alias** and *raises* on everything
outside its acceptance guard). It is therefore derived two-stage — a
static candidate read plus a one-time behavioral render probe (§6.2).

**Not useful:** `params.max_tokens` / `n_predict` (−1 = unlimited; the
static output default stands), `model_path` / `build_info` /
`model_ftype` (ops noise).

### 3.3 `POST /apply-template` — no-inference render

`POST {rootURL}/apply-template` applies the chat template to a
conversation **without inference** and returns the rendered prompt in the
`prompt` field. `model` goes in the **JSON body** (not the query
string), resolved against the provider's `settings.baseURL` with the
trailing `/v1` stripped. The plugin uses it as a one-time behavioral
probe of which `reasoning_effort` values a template actually maps
([§6.2](#62-variant-derivation)): identical rendered prompts mean aliased
levels, and a template `raise_exception` surfaces as HTTP 500.

**Hazard:** the 500 body embeds a jinja **source snippet**, so probe
failures reduce to a boolean and the body is discarded — the same
discipline as §3.2. The endpoint is *not* exempt from wake on a sleeping
model, so the probe runs only when fresh props say
`is_sleeping: false` (the probe gate, §6.2).

### 3.4 Router SSE — `GET /models/sse`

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
  drop is not. The Bun client stack running the plugin also closes the
  idle SSE connection after ~300 s even though the router keeps its end
  open — the plugin handles that exactly as it handles any close
  (§9.3): one warning, backoff reconnect, catch-up refresh, poll as
  backstop.
- **Auth:** the API-key middleware applies to every route except a small
  public set (`/health`, `/v1/health`, the frontend assets — metrics is
  not public); `/models/sse` is not in it. A router run with
  `--api-key` requires the SSE connection to carry the same `Authorization`
  / `X-Api-Key` the provider entry already uses for chat — the plugin
  sends the provider's `headers` on it (§7.1).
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

### 3.5 Router vs plain single-instance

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
| `POST /apply-template` | proxied to the child (`model` in the JSON body) | root endpoint; body `model` ignored |
| Wake side effects | an autoload props call can **load** a preset (LRU-evicting others at `max_instances`) | any non-exempt request (incl. `/apply-template`) **wakes** a sleeping model |
| `is_sleeping` in props | present | present |
| SSE | `GET /models/sse` registered (§3.4) | not registered |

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
   cache-invalidation guard is inert when args are absent. A plain-server
   model swap changes the `/models` `id` (the model name), which the
   deregistration-eviction rule already handles: old id gone → cache
   entry dropped; new id → no cache entry.
4. **Probe gating** (§5 step 3, §6.2): the behavioral probe runs only
   when fresh props say `is_sleeping: false` — otherwise it would wake a
   sleeping model. While sleeping with a changed template, that poll uses
   the static candidate set, cached under `effortSource: "static"`; the
   flag is what makes the probe run on the next load.
5. **`time.released`**: `created` is list-build time in *both* modes — a
   display-only proxy (the server exposes no release-date data). `created`
   is Unix **seconds**; `Model.Info.time.released` is **milliseconds** —
   mapped as `e.created * 1000` (§6.1).
6. **Version scope**: the plugin requires a build with `GET /props`
   including `chat_template_caps` and the `/models` `data[]` list (all
   recent builds). A build without the caps object degrades cleanly:
   missing caps parse to `false` → no effort variants, and the tools
   capability falls to the option/default.

## 4. Lifecycle (`src/index.ts`)

```
setup(ctx):
  1. resolve options (ctx.options ▸ options.jsonc sibling ▸ built-ins)
  2. read the stored inventory (previous run's output — the seed source)
  3. register the provider transform with the seed source
  4. first refresh (regardless of outcome)
  5. open SSE (router only; 404/405 → disabled for the plugin's life)
  6. start the safety-net poll timer
  7. on config reload / dispose: clear timer, close SSE
```

Ordering notes:

- **The transform is registered *before* the first refresh.** Transforms
  replay in order onto a fresh value on every registry rebuild, so the
  editor closure must read from the mutable `source.models` — and a
  mid-refresh publish must never race an unregistered transform. The
  registry therefore always has a (possibly empty or stale) inventory for
  the provider from the moment the plugin is active.
- **`ctx.storage` pre-seeding.** A restart shows the previous inventory
  immediately even if the service is momentarily unreachable: the seed
  source is the stored `Model.Info[]` from the last run, not the network.
  (The first boot of a brand-new install, with nothing stored, has the
  startup race of §9.2 instead.)
- `source.models` and the inventory cache hold **mapped `Model.Info[]`**
  — never raw endpoint payloads — so restarts replay a ready-to-publish
  inventory and the jinja `chat_template` can never reach storage (§3.2).
  The props cache holds only the whitelisted scalar projection
  (booleans, numbers, a bounded string set, the 64-hex `templateHash`) —
  never the template either (§8).
- **Provider lookup is re-read on every poll and on every SSE
  connect.** `settings.baseURL` (and the top-level `headers`) come from
  the target provider's own config entry each time (§7.1) — a config edit
  takes effect on the next cycle with no plugin restart. If the provider
  entry (or its `settings.baseURL`) is missing, the plugin logs one error
  and stays inert (no polling, no inventory writes).

Publishing is change-driven: the inventory is republished only when its
canonical hash changes (§5 step 6), then stored in `ctx.storage` and
announced via `ctx.provider.reload()`.

## 5. The refresh algorithm

One code path serves every trigger; the trigger only decides *when* it
runs.

1. **Model list.** `GET {baseURL}{modelsPath}` with an
   `AbortController` timeout (`timeoutMs`, default 5000). `baseURL` is
   the target provider's `settings.baseURL`, read from its own config
   entry and **re-read on every poll** (§7.1).
2. **Parse** `data[]` (defensive: non-array/missing → the whole refresh
   fails, last-good kept, step 9).
3. **Props for eligible entries.** For each entry whose `status.value` is
   `loaded` or `sleeping` — or that has **no `status` field at all**
   (plain single-instance server: loaded by construction, §3.5) —
   `GET {rootURL}{propsPath}?model={id}&autoload=false` (same timeout;
   bounded concurrency 2) → whitelist parse (§3.2) → `ModelProps | null`.
   With `propsForUnloaded: "autoload"` (§7.2), `unloaded` entries are
   fetched too — with `autoload=true`, which makes the router load them
   on demand (the documented eviction hazard, §3.2) — harmless on plain
   servers, whose params are ignored. Otherwise the call is skipped for
   `unloaded`/`downloaded`/`downloading`/`loading` (no running child —
   the 400 would be deterministic). Any per-model failure → `null`; no
   retry within the poll; one warn logged as `status + error.message`
   only (§3.2).
   The parse also yields the template's **sha256 digest** and the static
   candidate signals. The projection's `effortLevels` are then completed
   by the one-time `POST /apply-template` **behavioral probe** (§6.2)
   where *all* hold: `caps.supports_reasoning_effort` is true, the fresh
   props say `is_sleeping: false` (**probe gate** — the endpoint is not
   wake-exempt; a sleeping model keeps the static set this poll), and at
   least one of: no cache entry exists; the digest differs from the
   cache entry's `templateHash`; the cache entry's `effortSource` is
   `"static"` and `probeUnsupported` is not set (a static stand-in from a
   digest change while sleeping — this is what makes the probe actually
   run on the next load).
   Probe outcomes: **success** → new `templateHash` + probe-derived level
   classes + `effortSource: "probe"` stored in the cache (step 4);
   **404/405** → probe unsupported for this service: the entry is stored
   with the new `templateHash`, the static-set `effortLevels`,
   `effortSource: "static"`, and `probeUnsupported: true` (no further
   retries); **other failure** → the cache entry is left unchanged so the
   next poll retries. When the probe is gated (sleeping) but the digest
   changed, step 4 stores the new `templateHash` with the static candidate
   set and `effortSource: "static"` — the next non-sleeping poll
   re-probes. **Invariant:** a cache entry's `effortLevels` are always
   the ones derived for its `templateHash`, and `effortSource` records
   how they were derived (`"probe"` | `"static"`). A digest-unchanged
   entry with `effortSource: "probe"` reuses its cached `effortLevels` —
   no re-probe.
4. **Props cache** (option `propsCache`, default on). The persisted
   cache (`"props-cache"` in `ctx.storage`, shape
   `{ <model-id>: { at, props } }` where `props` is the whitelisted
   projection) is merged with the fresh results:
   - **Write:** for each *fresh* id, update the entry only when the
     projection content changed (compared ignoring `at`) — timestamps
     never cause storage churn.
   - **Evict:** drop every entry whose id is absent from this poll's
     `/models` list (a deregistered preset leaves no residue).
   - **Invalidate:** drop an entry whose cached `n_ctx` disagrees with
     the model's current `--ctx-size` arg (the preset was repointed;
     treat as absent for this poll). Router-only input — the guard is
     **inert when `status.args` is absent** (plain servers, §3.5; there a
     model swap changes the id and eviction handles it). The guard is
     cheap and re-cached on the next load.
   - Persist to `ctx.storage` only when dirty. The pure merge/evict/
     validate helpers live in `props.ts` (unit-tested); the `ctx.storage`
     plumbing is in `index.ts`.
5. **Map.** Each entry → `Model.Info` via `map.ts` with props =
   **fresh ▸ validated cached entry ▸ `null`** (§6), then append the
   resolved aliases (§6.3). Mapping is source-agnostic — it cannot tell
   fresh from cached (deliberate: option changes re-apply to cached
   values on the next poll).
6. **Hash.** `canonicalHash` over the per-model projection
   `[id, limit, capabilities, variants, enabled]`, array sorted by `id`,
   stable JSON stringify. The jinja template is gone by construction
   (dropped at the parse boundary, §3.2), so it can never enter the hash;
   cache `at`-timestamps are not part of the projection either.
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

    Plain servers (no `/models/sse` route) and `sse: false` → timer only.

**Churn profile.** Rebuilds track actual state changes, not polls. The
load-side flip is the first poll that sees a preset `loaded` with no
cache entry — props succeed in that same poll, so the auto-derived
variants and props-derived modalities appear (one hash change, one
rebuild) and the cache is seeded. Sleep and full unload then cause **no**
inventory change: the cached projection yields the same derived values,
so the hash is stable (the cache also keeps props-only details alive,
e.g. the `video` input modality that the router's `/models`
`input_modalities` omits). Preset removal is one rebuild (the entry
disappears) plus the cache eviction from step 4. A plain-server model
swap (new GGUF → new id) is the same: one rebuild + eviction, then the
new id's first-load rebuild.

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
| `providerID` *(required)* | option `providerID` (default `"llamacpp"`) |
| `name` *(required)* | `o.name` ?? prettified `e.id` (spaces, title case) — the endpoint exposes no display name |
| `variants` *(required)* | `o.variants` ?? (if `autoVariants` && `p` → derive, §6.2) ?? `defaults.variants` ([]) — then `o.extraVariants` merged in (§6.3) |
| `time.released` *(required)* | `e.created * 1000` ?? 0 — `created` is Unix **seconds** and is list-build time in *both* modes, not a release date (§3.5); `time.released` is **milliseconds**. A display-only proxy |
| `cost` *(required)* | `[]` — local service, no cost model |
| `status` | `"active"` — the plugin never reports other states (unloaded is expressed via `enabled`, §6.4) |
| `enabled` | §6.4 (unloaded-model policy: `includeUnloaded` / `disableUnloaded`) |
| `limit.context` *(required)* | `o.limit.context` ?? `p.n_ctx` (if props) ?? `--ctx-size` parsed from `e.status.args` *(router-only link; skipped when absent — §3.5)* ?? `e.meta?.n_ctx` *(plain entries always; router entries only while the child runs — reached when props are absent, where it beats the default)* ?? `defaults.limit.context` (160000). If both `p.n_ctx` and `--ctx-size` exist and disagree → warn, props wins (runtime truth) — only *fresh* props can reach this; the §5 step 4 guard already drops cached entries whose `n_ctx` no longer matches the args |
| `limit.output` *(required)* | `o.limit.output` ?? `defaults.limit.output` (32768) — props `max_tokens`/`n_predict` are −1 (unlimited) and unusable |
| `capabilities.tools` | `o.capabilities?.tools` ?? `p.caps.supports_tools` (if props) ?? `defaults.capabilities.tools` (true) |
| `capabilities.input` | `p.modalities` mapped (always `text`; `vision`→`image`, `video`→`video`, `audio`→`audio`) ?? `e.architecture.input_modalities` (validated subset of known media types) ?? `defaults.capabilities.input` (["text"]) |
| `capabilities.output` | `e.architecture.output_modalities` *(router-only field; plain servers fall through)* ?? `defaults.capabilities.output` (["text"]) — llama.cpp models are text-output in practice |
| `settings` *(optional)* | **not set** — `/props` `default_generation_settings.params` is the *server-wide* sampling defaults, not a per-model authoritative limit (and its output-limit values are −1/unlimited); generation parameters stay under OpenCode's own model settings |
| `headers` *(optional)* | **not set** — llama.cpp servers expose no per-model auth; network-level auth belongs outside the provider |
| `body` *(optional)* | **not set** — a static per-model body would conflict with the per-variant `chat_template_kwargs` settings; nothing else to inject |
| `package` *(optional)* | **not set** — local llama.cpp presets have no package identity |
| `family` *(optional)* | **not set** — `/models` `architecture` is the modalities object only (no family string) and `Model.Family` is a branded value; parsing a family from the id prefix would be deployment-specific guessing |

### 6.2 Variant derivation

Derived only when props are available (fresh or cached) and `autoVariants`
is on; every emitted setting is a plain constant built by the plugin —
never taken from the template.

Effort levels need two signals because **literal presence in the template
is not support** (a template can quote a level as a deprecated alias and
*raise* on everything outside its accepted set — §3.2):

1. **Static candidates** (`props.ts`, in place, every poll — bounded
   pattern reads, no template text retained): when
   `caps.supports_reasoning_effort` is true, extract
   - **acceptance guard** — literals of a `not in ( … )` guard whose
     block calls `raise_exception`; the template's declared supported set
     (the Qwen3.8 template: `('xhigh','medium','low')`);
   - **default level** — the value of `reasoning_effort|default('…')`
     (here `'xhigh'`);
   - **comparison literals** — literals in `… == '…'` contexts around
     `reasoning_effort` (includes aliases — candidates, not answers).
   No guard found → candidates = comparison literals (degraded mode).
2. **Behavioral confirmation** (`probe.ts`, one-time per template digest
   and only while the model is not sleeping — §5 step 3): `POST
   {rootURL}/apply-template` (no inference, §3.3) with a small single
   user turn and `chat_template_kwargs: { enable_thinking: true,
   reasoning_effort: <L> }` for each candidate `L`, in the fixed
   vocabulary order — `minimal, low, medium, high, xhigh, max` plus any
   template-specific comparison literals appended after it,
   alphabetically — plus a baseline render without `reasoning_effort`.
   Classify by sha256 of the rendered `prompt` field (computed in memory;
   the prompt is never logged):
   - HTTP 400/500 (template `raise_exception`) → **rejected**; the body
     is discarded (it embeds a jinja source snippet, §3.2);
   - prompt hash ≡ baseline hash → **default-alias** (renders
     identically to the template default, e.g. `high` ≡ `xhigh`);
   - distinct hash → **mapped** level.

   On probe failure the static guard set stands in for `effortLevels`
   (degraded, never a crash); `effortProbe: false` skips the probe
   entirely.

**Emission:** one variant per *distinct rendered class*, in vocabulary
order, labeled by the class member that (a) is in the acceptance guard,
else (b) is the default level, else (c) is last in vocabulary order — so
an alias class emits the canonical level (`{high, xhigh}` → `xhigh`),
never the alias:

```jsonc
{ "id": <level>,
  "settings": { "chat_template_kwargs": { "enable_thinking": true,
                                          "reasoning_effort": <level> } } }
```

If `variantReasoningEfforts` is set, the emitted set is further
restricted to that list (still intersected with what the template
actually maps).

- **`no-think` variant:** if `noThinkVariant` (default true) and the
  template mentions `enable_thinking`, append
  `{ "id": "no-think", "settings": { "chat_template_kwargs":
  { "enable_thinking": false } } }`.
- **No props** (never-loaded preset, or one evicted/invalidated per
  §5 step 4) → `defaults.variants` / []. Explicit `overrides[<id>]
  .variants` always win and work in any load state and with or without a
  cache — that is how a curated variant set stays in effect while
  auto-derivation serves future presets.

For a Qwen3.8 template this yields exactly
`low / medium / xhigh / no-think`: `low`/`medium` render distinctly,
`high` is an alias of `xhigh`, and `minimal`/`max` are rejected by the
template.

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
  Works in both server modes (a plain server's single model can be
  aliased too).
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

`includeUnloaded: true` is the default — all models selectable. A router
with on-demand loading (`models_autoload: true`) can serve an unloaded
preset when a chat requests it, so hiding it would lose real models.
(On plain single-instance servers the option is inert — the single model
is never "unloaded".) Operators who prefer strict behavior set
`disableUnloaded: true` (visible but `enabled: false`; wins over
`includeUnloaded: false`) or `includeUnloaded: false` (hidden; the entry
is dropped and aliases targeting it are skipped, §6.3). Transient
statuses (`loading`, `downloading`, `downloaded`) are *not* "unloaded"
for this policy — they stay selectable.

The sleep nuance: with `--sleep-idle-seconds N`, a model that went idle
stays `sleeping` for N seconds — still "running" for `/props` purposes
(the router child answers; a plain server serves cached props) — so its
props stay *fresh* through the sleep window. After a full unload (or LRU
eviction) the persisted props cache (§8) keeps the last derived values,
so load-state changes are invisible in the inventory: only preset
removal (cache eviction) or repointing (cache invalidation) changes what
an unloaded model presents.

## 7. Configuration

### 7.1 The service URL is not an option

The plugin reads `settings.baseURL` from the target provider's own
`opencode.jsonc` entry (`ctx.provider.get({ providerID })`, re-read on
every poll and on every SSE connect, §4). The provider has to be
configured anyway — it is how OpenCode chats with the service — so there
is exactly one source of truth, and a config edit takes effect on the
next cycle. If the provider entry (or its `settings.baseURL`) is missing,
the plugin logs one error and stays inert (no polling, no inventory
writes).

If the provider entry has **top-level `headers`** (a sibling of
`settings`, e.g. `Authorization` for a router behind `--api-key`), they
are sent on every plugin request — the discovery fetches, the props
fetches, the probe, and the SSE connection, all of which the API-key
middleware covers (§3.4). No separate URL or auth option exists.

### 7.2 The option set

Resolution order per top-level key (shallow): `ctx.options` (the
object-form `plugins` entry) ▸ an `options.jsonc` sibling of
`src/index.ts` (checkouts only — npm installs ship none; copy
[`options.example.jsonc`](../options.example.jsonc)) ▸ built-in defaults.
The sibling file is parsed with a tiny string-aware JSONC stripper
(comments, trailing commas) — no dependency.

Invalid values for a key fall back to the next source (no throw), except
a malformed JSONC file, which is logged and skipped (re-resolved without
it). Two keys merge per leaf instead of per key, because a partial user
entry must not clobber built-in sub-values: `defaults` (built-in ▸ file
▸ ctx, per leaf) and `overrides` (per model id, then per field) — and
`aliases` per alias key.

The full option set — every key, its type, default, and what it does —
is documented in [`options.example.jsonc`](../options.example.jsonc) and
the [README](../README.md). The keys with real semantics behind them:

- `providerID` — the provider whose inventory is managed **and** the
  entry the service URL is read from (§7.1); they must match the config.
- `sse` / `refreshMs` — the trigger pair: with SSE active, events drive
  refreshes and the poll is the staleness-bounding safety net (the stream
  has no keepalive, §3.4); on plain servers or with `sse: false` the poll
  is the sole trigger. Raise `refreshMs` to cut steady-state traffic once
  SSE is proven on a network.
- `propsForUnloaded` — `"never"` (default) keeps the plugin read-only;
  `"autoload"` makes the router load unloaded presets for their props,
  which can LRU-evict the active model at `max_instances` — use only
  knowingly (§3.2).
- `propsCache` — persistence of the last-known props projection so
  unloaded models keep their derived values (§8); `false` sends them
  back to defaults on every poll.
- `autoVariants` / `variantReasoningEfforts` / `noThinkVariant` /
  `effortProbe` — the variant-derivation knobs of §6.2.

### 7.3 Installation mechanics

The plugin loads from an explicit `plugins` entry only — never from a
discovery path (a directory under a `plugins/` discovery dir would load
twice: once by discovery, once by the entry). The object-form entry is
what delivers `ctx.options`; a bare entry works only when the provider
is named `llamacpp` (the default `providerID`). Install paths: npm spec
(`llama-sync`), git spec (`github:mattzink/llama-sync`), or a local
directory path (development). The repository root is deliberately kept
**outside** any discovery path.

## 8. Persistence and change detection

`ctx.storage` (durable JSON, scoped to this plugin) holds two rows:

| Key | Shape | Written |
| --- | --- | --- |
| `"inventory"` | `{ hash, models: Model.Info[], at }` — the *mapped* inventory | only on a publish (hash change, §5 step 8) |
| `"props-cache"` | `{ <model-id>: { at, props: ModelProps } }` — the whitelisted projection | only when dirty (§5 step 4) |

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
(preset repointed) — the cache can never grow unbounded. The serialized
cache contains only scalars: numbers, booleans, the bounded level-name
set, and the 64-hex `templateHash` — never the template (§3.2).

**Canonical hash.** Change detection is `sha256(stableStringify(sorted
per-model projections))` over `[id, limit, capabilities, variants,
enabled]` — the structural state of the inventory and nothing else.
Entries sort by `id`, variant arrays sort by variant `id`, modality
arrays sort, and object keys stringify sorted, so the hash is stable
across order jitter; it is sensitive to exactly the changes a user can
see (a model added/removed, a limit or capability moved, a variant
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
| provider entry or `settings.baseURL` missing | one error log; the plugin stays inert (no polling, no writes) |
| `options.jsonc` malformed | one error log; options re-resolved from `ctx.options` + built-ins |
| invalid option value (any key) | silent fallback to the next source (no log, no throw) |
| `GET /models` fails (network, timeout, HTTP, bad shape) | one warn; last-good inventory kept; never publishes an empty list on a failed fetch |
| per-model `GET /props` fails | `null` for that model; the §6.1 fallback chain (cache → args/meta → defaults) applies; never aborts the refresh; logged as `HTTP <status>: <error.message>` only (§3.2) |
| effort probe fails (transient) | the static candidate set stands in; the cache entry is untouched so the next poll retries |
| `POST /apply-template` 404/405 | probe unsupported for this service; recorded once (`probeUnsupported`), never retried |
| `ctx.storage` get/set fails | one warn; the in-memory state continues (degraded to no persistence for that operation) |
| SSE connect 404/405 | one warn; SSE disabled for the plugin's life (polling continues) |
| SSE connect/transient failure | one warn; retry with backoff 1 s → 60 s |
| SSE stream end (clean or error) | one warn; reconnect with backoff + catch-up refresh |
| refresh throws (unexpected) | one error log; in-flight state reset; the next trigger retries |

### 9.2 Startup and re-activation

Plugin `setup` runs **before** the provider is fully registered, so the
first refresh is inert ("provider not found or has no `settings.baseURL`")
and the first SSE attempt can fail; recovery comes within ~1 s via the
SSE-retry catch-up refresh (plain servers: the first `refreshMs` poll).
With a stored inventory, the models are seeded from storage at t = 0
regardless — the pre-seed is what makes a restart show the inventory
immediately.

The opencode supervisor takes an index-aligned prefix diff of the
`plugins` array: **any** edit to it — including one that merely shifts an
existing entry's index — re-activates the plugin (full teardown +
`setup`). Provider-section edits (e.g. `baseURL`) re-activate it too:
the new `setup` reads the new provider for both the refresh and the SSE
connection.

### 9.3 Stream lifetime

The router sends nothing on an idle stream (§3.4), client HTTP stacks —
and some middleboxes — close idle connections after a few minutes, and
a silent network drop is undetectable from the stream. All of it
converges on the same design: SSE is a change detector, never a data
source (§3.4). A close produces one warning, a backoff reconnect (1 s →
60 s), and an immediate catch-up refresh; the `refreshMs` poll runs
unconditionally as the backstop. **Worst-case staleness is one poll
interval**, regardless of what happens to the stream.

### 9.4 Logging

All plugin log lines are `console.warn`/`console.error` tagged
`[llama-sync]`; in a directly started `opencode serve --print-logs` they
appear in the service log as raw, untimestamped stdout lines interleaved
with the structured lines (grep `\[llama-sync\]`). A healthy run is
completely silent: hash-equal refreshes publish nothing, a live stream
emits nothing, and the safety-net poll logs nothing. Failure text is
bounded by construction — HTTP status plus `error.message` only
(§3.2) — so a server response can never dump a payload (or a template)
into the log.

## 10. References

**llama.cpp** (b11277, commit `eae11d221`)

- Server source: `tools/server/server-models.cpp` (router model manager,
  `/props` proxy, `notify_sse` sites), `server-context.cpp` (plain
  `/props` handler, sleep exemption), `server.cpp` (route tables)
- Server README: sleeping on idle, `POST /apply-template`,
  `--sse-ping-interval`, `--api-key`

**OpenCode**

- V2 docs (plugins guide, providers guide, models → aliases/variants):
  [opencode.ai/v2/docs](https://opencode.ai/v2/docs)
- [`@opencode/plugin`](https://www.npmjs.com/package/@opencode/plugin)
  SDK (pinned `^2.0.20`) — the type definitions are the authoritative
  plugin API contract
- [`anomalyco/opencode`](https://github.com/anomalyco/opencode) v2.0.20
  source — the plugin loader (`Host.resolve`, local-directory entry
  resolution)

**npm**

- [`llama-sync`](https://www.npmjs.com/package/llama-sync) — the
  published package
- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) —
  the CI publish mechanism (README → Publishing)
