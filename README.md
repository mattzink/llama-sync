# llama-sync

OpenCode V2 plugin that keeps a **live model inventory** for one or more
OpenAI-compatible inference providers — llama.cpp (`llama-server` router
or single-instance) and Basalt. One entry watches each configured service
over its management endpoints and publishes the models — with correct
limits, capabilities, and thinking/reasoning **variants** — to OpenCode
automatically. Add a preset on the service and it appears in `/models`
without touching `opencode.jsonc`.

OpenCode has built-in model discovery for Ollama, LM Studio, and vLLM,
and config-driven gateway discovery (`providers.<id>.discovery`, with
`openai`, `openrouter`, and `litellm` formats) for model lists served
by gateways. Gateway discovery reads only the model list — for a direct
llama.cpp service the `openai` format yields served model IDs — and it
does not call `/props`, track load state or the router's SSE stream, or
carry per-model options and aliases. This plugin supplies the
llama.cpp/Basalt inventory gateway discovery does not read, and it stays
current while the service changes.

## What you get

- **Dynamic inventory** — the provider's model list comes from the
  service's `GET /models`, fetched at startup and refreshed on service
  events (llama.cpp router SSE) and by a periodic safety-net poll. A
  preset added or removed on the service appears or disappears in
  `/models` within one refresh cycle — no restart, no config edit.
  Basalt has no event stream, so its refresh is poll-driven.
- **Per-model config out of `opencode.jsonc`** — display names, limits,
  capabilities, and variants live in versioned plugin options
  (`overrides` / `aliases` / `defaults`), not the global config.
- **Service-derived model knowledge** — per-model capability flags,
  context limits, and modalities come from `GET /props`; reasoning
  **variants** come from the service's structured effort tiers (llama.cpp
  `/props` fields, b11944 and later, or Basalt's model-list
  `reasoning.supported_efforts`) plus the `no-think` signal. Engines or
  builds without effort-tier data simply get no effort variants.
- **Read-only, non-blanking** — the plugin never causes a model to load
  and never publishes an empty list on a failed fetch; a service outage
  keeps showing the last known inventory, and the plugin never takes the
  OpenCode server down with it. (Basalt's `/props` for an unloaded model
  is a metadata-only read and does not start a load.)

The providers themselves need **no `opencode.jsonc` entry**: the plugin
provisions each managed provider — the OpenAI-compatible package, an
enabled activation, and the service settings (`url` and `headers`) — the
same way a hand-written config entry would, so the plugin's own requests
and OpenCode's chat requests both reach the service (and carry the
headers). If you keep a `providers.<id>` entry for a managed provider,
its values win per key over the provisioned ones.

The service URL is the **`url` option**. The root form (no trailing
`/v1`) is canonical — `/props` is served at the root on both engines
(and llama.cpp's `/models/sse` there too) — and a trailing `/v1` is
tolerated and stripped where needed. The plugin appends `/v1` to the
provider's chat base URL when it provisions the record, because the
OpenAI-compatible package appends `/chat/completions` (Basalt serves
that route only under `/v1`). A `providers.<id>` entry's
`settings.baseURL` wins over the option, and `url` may be omitted
entirely when one exists (include `/v1` there for OpenAI-compatible
chat).

## Requirements

- **opencode v2** (the plugin runs *inside* the opencode server — no
  extra process).
- **A supported inference service**, auto-detected per provider or set
  with `engine`:
  - **llama.cpp** (`llama-server`, recent build) in either mode:
    **router mode** (multiple presets, each a child process) or a **plain
    single-instance server** (one model). The plugin needs a build that
    serves `GET /props` with `chat_template_caps` and the `/models`
    `data[]` list (all recent builds); without the caps object it degrades
    cleanly (no auto-variants, tools capability falls to the default).
    Effort variants additionally need the structured
    `reasoning_effort_levels` field added in b11944 — on older builds the
    plugin runs unchanged and simply emits no effort variants.
  - **Basalt** — an OpenAI-compatible server. Its lazy-loading feature is
    opt-in and configured on the service, not by the plugin; the plugin
    handles unloaded/failed states when they are present. It reads the
    `/models` list, `/props` for loaded and unloaded models (metadata-only;
    never a load trigger), and polls for change detection. Effort tiers
    come from the model list's `reasoning.supported_efforts`.
- Node + pnpm (via [mise](https://mise.jdx.dev)) for **development
  only**.

## Install

The plugin loads from an explicit `plugins` entry — never from a
discovery path (a directory under a discovery path would load twice).

**Published (npm):**

```bash
opencode plugin add llama-sync            # npm
opencode plugin add llama-sync@latest     # npm, auto-updating
opencode plugin add github:mattzink/llama-sync   # or from git
```

`opencode plugin add` writes a bare entry to your global config (the
command prints which file) — that is all it can express (`plugin add`
takes only a package spec, there is no options flag). That entry has no
options, so the plugin has no providers to manage and stays inert —
replace it with the object form to configure at least one provider:

```jsonc
{
  "plugins": [
    {
      "package": "llama-sync@latest",
      "options": { "local-llama": "http://host:8080" }
    }
  ]
}
```

The `options` object maps **provider id → service base URL** (a bare
string) or **provider id → per-provider options** (an object; see
[Options](#options)). One entry manages every provider in the map, and
the plugin provisions each provider for OpenCode — the
OpenAI-compatible package, an enabled activation, and the service
settings — so no `providers` section is needed.

**Existing `providers` entries keep working.** A `providers.<id>` entry
for a managed provider still supplies that provider's settings — its
values win per key over the provisioned ones — and the `url` option may
be omitted entirely (the record's `settings.baseURL` becomes the URL
source). The two forms compose:

```jsonc
{
  "providers": {
    "local-llama": {
      "name": "local-llama",
      "package": "aisdk:@ai-sdk/openai-compatible",
      "settings": { "baseURL": "http://host:8080/v1" }
    }
  },
  "plugins": [
    {
      "package": "llama-sync",
      "options": { "local-llama": {} }
    }
  ]
}
```

**Pre-map entries keep working.** A `options` object with a top-level
`providerID` key (the single-provider flat form from before the map) is
still read as one provider's options, named by that key — no migration
needed; the map form above is preferred.

Do not add `discovery` to a managed provider's `providers.<id>` entry:
OpenCode's gateway discovery runs after plugin transforms and overwrites
each listed model's name, capabilities, and variants with its own
list values, and it re-adds model ids the plugin filtered out. The
plugin already supplies the live inventory for that provider.

If models never appear, check the log:
`no providers configured: options must map each provider id to its
options (or a bare base URL); plugin is inert` means the entry has no
options at all, and
`<id>: no service URL (no url option and no settings.baseURL in the
provider record); provider is inert` means that provider's `url` is
missing and no `providers.<id>` entry supplies one.

**Keeping up to date.** An entry whose package spec names a moving
target — `llama-sync@latest`, or a version range such as
`llama-sync@^1.0.0` — updates itself on opencode ≥ 2.4.0: the runtime
checks for a newer match at startup and every 24 hours, and installs
and reloads it without a restart; if a new version fails to load, the
previous one keeps running. A bare `llama-sync` entry (what
`opencode plugin add llama-sync` writes) is checked and reported, but
not installed — to move it:

```bash
opencode plugin update llama-sync
opencode service restart
```

Pinned entries (e.g. `llama-sync@1.0.42`) are skipped by updates by
design — change the version in config to move them.

**First boot.** The plugin re-seeds each provider from the inventory it
stored on its previous run, so the models are present in `/models`
immediately on restart. On a brand-new install (no stored inventory
yet) the models appear as soon as the first refresh succeeds — usually
within ~1 s: the first refresh runs during plugin setup, and the SSE
catch-up refresh (or, without SSE, the first poll) covers the startup
window.

## Options

The options object maps **provider id → per-provider options**: a bare
string value is shorthand for `{ "url": "…" }`, and one entry manages
every provider in the map. Set options in the `options` object of your
plugin entry (see [Install](#install)); if you're running from a
checkout, you can instead keep them in an `options.jsonc` file next to
`src/index.ts` — start from
[`options.example.jsonc`](options.example.jsonc), which documents the
full option set, key by key. When both are present they merge per
provider, per key, with the `opencode.jsonc` value winning. A few of
the important ones (all per provider):

| Key | Default | Description |
| --- | --- | --- |
| `url` | `null` | The service's base URL (http/https). The root form (no trailing `/v1`) is canonical — `/props` is served at the root on both engines (and llama.cpp's `/models/sse` there too) — and a trailing `/v1` is tolerated and stripped where needed. The provisioned chat base URL ends in `/v1` (the OpenAI-compatible package appends `/chat/completions`). A `providers.<id>` config entry's `settings.baseURL` wins over the option (include `/v1` there for OpenAI-compatible chat); with neither present the provider is inert (one log line after a cycle) |
| `engine` | `"auto"` | Engine adapter: `"auto"` detects llama.cpp vs Basalt from the `/models` rows (`owned_by: "basalt"` / `reasoning`), falling back to llama.cpp when no marker is present. Set `"llamacpp"` or `"basalt"` explicitly when a proxy strips the markers or detection must be deterministic |
| `headers` | `{}` | Headers sent on the plugin's own requests — and, via the provisioned provider record, on OpenCode's chat requests too. E.g. `Authorization` for a router behind `--api-key` |
| `sse` / `refreshMs` | `true` / `30000` | The trigger pair: with SSE active, llama.cpp router events drive refreshes and the poll is the safety net that bounds staleness; on plain servers, Basalt (no SSE endpoint), or with `sse: false` the poll is the sole trigger |
| `includeUnloaded` / `disableUnloaded` | `true` / `false` | Policy for unloaded states — `status.value === "unloaded"` on llama.cpp and Basalt, plus `"failed"` on Basalt: selectable (a service with on-demand loading — llama.cpp `models_autoload: true`, or Basalt with its opt-in lazy loading enabled — can serve them), visible-but-disabled, or hidden. Basalt's `loading` stays transient/selectable and `asleep` is not unloaded; inert on plain llama.cpp single-instance servers |
| `excludeModels` | `"^models--"` | Discovered model names matching this regex (a JS regex source, `.test` semantics) are never registered — no props fetches, no props-cache entries, aliases targeting them are skipped. The default hides the `models--…` names llama.cpp's router assigns to models it discovers in the models directory rather than in the preset file (the Hugging Face cache layout `models--<org>--<repo>`); `null` disables the filter |
| `autoVariants` | `true` | Derive thinking/reasoning variants from the engine's tier source — llama.cpp props `reasoning_effort_levels` (b11944 and later) plus `no-think` when the template supports `enable_thinking`; Basalt list `reasoning.supported_efforts` (reversed to lowest-first) with `"none"` mapped to `no-think`. `variantReasoningEfforts` restricts effort levels, `noThinkVariant` toggles `no-think` |
| `propsForUnloaded` | `"never"` | llama.cpp routers only. `"never"` keeps the plugin read-only (props only for running models). `"autoload"` also fetches props for unloaded models — the router loads them on demand, which can LRU-evict the active model at `max_instances: 1`. When Basalt's opt-in lazy loading is enabled, its unloaded props are metadata-only and always fetched (never with autoload) regardless of this option |
| `propsCache` | `true` | Persist the last-known per-model projection (whitelisted scalars only) so an unloaded model keeps its previously derived values; fresh props always win |
| `overrides` / `aliases` / `defaults` | `{}` / `{}` | Per-model overrides (keyed by model id), extra catalog entries aliasing a discovered model, and the fallback values — see [`options.example.jsonc`](options.example.jsonc) |

## Service notes

### llama.cpp

**Router vs plain server.** Both work. Router mode additionally reports
`status` (load state), `architecture` (input/output modalities), and
serves the SSE event stream; a plain single-instance server has none of
these and the plugin falls back through the derivation chain (props
`modalities` → defaults; no status → treated as loaded).

**`/props` and the `chat_template` hazard.** The props endpoint returns
the model's raw Jinja `chat_template`. Some templates embed
media-placeholder tags (`__media__`) that look like multimodal media
references to the model — letting the template text reach storage,
logs, or an LLM context can poison agent turns. This plugin reads the
template *in place* for one bounded signal (`enable_thinking`
presence), takes the effort levels from the structured capability
fields instead, and discards the template: no template text ever
survives the parse boundary into storage, the inventory, logs, or error
messages. The same applies when you probe the service yourself — filter
the response (e.g. a jq whitelist) so the ~10 KB template never enters
your conversation context.

**Change notification.** Routers broadcast model changes on
`GET /models/sse` (no keepalive, no history). The stream is treated as a
*change detector, never a data source*: every event and every (re)connect
triggers a full re-fetch, and the `refreshMs` poll runs unconditionally
as a safety net that bounds worst-case staleness.

**Stream lifetime.** The router sends nothing on an idle stream (no
periodic ping), and client HTTP stacks — and some middleboxes — close
idle connections after a few minutes. When that happens the plugin logs
one warning, reconnects with backoff (1 s → 60 s), and immediately runs
a catch-up refresh; any event missed during the gap is picked up by the
next `refreshMs` poll, so model changes are never stale for more than
one poll interval.

**Unloaded models and the props cache.** Full props require a running
instance (`autoload=false` + unloaded → 400 by design; defaulting to
`autoload` would load models and, on `max_instances: 1` routers,
LRU-evict the active one — so the default is `"never"`). A model that
has ever been loaded keeps its derived values afterwards, because the
last-known props projection is persisted; only never-loaded presets run
on `defaults`. With `--sleep-idle-seconds`, a sleeping model still
answers `/props`, so props stay fresh through the sleep window.

**If your selected default model is removed from the service
inventory**, OpenCode surfaces `Model unavailable`; the plugin never
auto-reselects.

### Basalt

**Lazy loading is opt-in.** Basalt's lazy-loading feature is controlled on
the service, not enabled by the plugin. When the feature is enabled,
`/models` can report rows with a status (`loaded`, `unloaded`, `loading`,
or `failed`) and reasoning tiers (`reasoning.supported_efforts`, ordered
highest-first; may include `"none"` for thinking off). The plugin
publishes that inventory without triggering a load: `/props` for loaded
and unloaded rows is a metadata-only read and is fetched with autoload
off, while `loading` and `failed` rows skip props calls. `asleep` is a
separate flag from load status — a sleeping model remains loaded and is
not treated as unloaded.

**Variants and capabilities.** Effort variants come from the list's
`supported_efforts`, normalized to lowest-first; `"none"` becomes the
`no-think` variant (`{ chat_template_kwargs: { enable_thinking: false }
}`). Basalt's reduced `chat_template_caps` has no `supports_tools`;
`supports_tool_calls: true` supplies the tools capability. The same
`chat_template` hygiene applies: the raw template never survives the
props parse. Basalt has no `/models/sse` endpoint, so the plugin skips
the SSE attempt and relies on `refreshMs` polling. `failed` rows follow
the same `includeUnloaded` / `disableUnloaded` policy as unloaded ones,
and API-key headers work through the same `headers` option.

---

*Everything below is for people who work on the plugin itself, not for
users.*

## Development

```sh
mise install        # node + pnpm per mise.toml / package.json
pnpm install
pnpm typecheck
pnpm test           # pure modules only — no opencode runtime, network, or filesystem
```

Live verification (the real plugin in an isolated opencode service
against the router and a mock router) is manual, driven by
`scripts/e2e-oc-server.mjs` — start/reuse/stop/wipe the isolated
scratch in `--provider <id>=<baseURL>` or `--mock` mode —
[`docs/testing.md`](docs/testing.md) §3.

Source layout: `src/discover.ts` (models list), `src/engines/` (one
adapter profile per engine: detection, list-row projection, status and
props eligibility, variant source), `src/props.ts` (whitelist props parse
+ cache helpers), `src/sse.ts` (frame parser, coalescing scheduler,
backoff), `src/map.ts` (inventory construction), `src/options.ts`,
`src/hash.ts`, `src/index.ts` (the only module that touches `ctx` —
lifecycle wiring).
The module-by-module picture is in
[`docs/design.md`](docs/design.md) §2. Tests live in `src/test/` with
JSON fixtures (`src/test/fixtures/`).

The repository root has a one-line `index.ts` that re-exports
`./src/index.js`. It exists only because OpenCode resolves
*local-directory* plugin entries to `<dir>/index.*` (it does not read
`package.json` `exports` for that case); npm and git installs resolve
through `exports` and are unaffected by it.

### Local environment (git-ignored)

`docs/local.md` is the designated place for each developer to keep
local development environment specifics — facts about their own machine
that never belong in the committed tree, such as the llama.cpp
verification service's host/port and deployment flags, the port and
config location of a daily opencode service, the scratch root for
live verification (and its mock router), the current live plugin entry
in `~/.config/opencode/opencode.jsonc`, and reference checkouts (the
opencode repo). The file is git-ignored and optional: it does not
exist on machines that have never created it, and nothing in this repo
requires it.

## Publishing

The published package is [`llama-sync` on
npm](https://www.npmjs.com/package/llama-sync).

Publishing is CI-only, on a **daily schedule** (09:00 America/Denver)
with a manual trigger (Actions tab → *Create release* → *Run workflow*)
for urgent releases — a push to `main` no longer publishes on its own,
so merged PRs don't each get a release. Each run first guards on
commits since the last release tag and skips if there are none.

The version is `<major>.<minor>.<n>`: the `major.minor` base is read
from `package.json`, and `<n>` is one past the
highest patch already published under that base on npm (e.g. last
published `1.0.7` → `1.0.8`) — failed and skipped runs consume nothing,
so the sequence has no gaps. Bump the base in `package.json` manually
to move builds to a new base (e.g. `1.1.0` → first build `1.1.1`).
Each published build is `npm publish`ed and tagged `v<version>` as a
GitHub release listing the commits since the previous one.

The workflow publishes via npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC):
each run gets a short-lived token GitHub mints for that specific run of
this specific workflow file — no npm token or repository secret is
stored anywhere. The one-time setup (already done for this repo):

1. Publish the base once from a checkout: `npm login`, then
   `npm publish`. This creates the package, which is required before a
   trusted publisher can be configured.
2. npmjs.com → `llama-sync` → **Package settings → Trusted publishers
   → Add**: GitHub Actions, the account that owns the repository,
   repository `llama-sync`, workflow filename `release.yml` — and tick
   **Allow `npm publish`** (configurations created after 2026-09-03
   default to *staged* publishing only, which would leave every build
   awaiting manual approval).

The repository is public, so npm attaches a provenance attestation to
each build automatically. Note: the `repository.url` in `package.json`
must keep matching the GitHub repository exactly — npm validates it
against the publisher configuration.

Pin a specific build with `opencode plugin add llama-sync@1.0.42`. A
manual publish from a checkout is `npm publish` (typecheck and tests
run first via `prepublishOnly`).

## Documentation

- [`docs/design.md`](docs/design.md) — the current design: the service
  surface (both modes), lifecycle and refresh algorithm, the mapping to
  `Model.Info`, configuration, persistence, and error/degradation
  behavior.
- [`docs/futures.md`](docs/futures.md) — candidate future work (unrun
  live-verification items, upstream changes, open decisions).
- [`docs/testing.md`](docs/testing.md) — the testing strategy: unit,
  static/CI, and live verification.
- [`options.example.jsonc`](options.example.jsonc) — the full option
  set, key by key.

## License

MIT — see [LICENSE](LICENSE).
