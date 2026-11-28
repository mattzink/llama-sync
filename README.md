# llama-sync

OpenCode V2 plugin that keeps a **live model inventory** for a llama.cpp
provider: it watches a `llama-server` (router or single-instance) over
its management endpoints and publishes the models — with correct limits,
capabilities, and thinking/reasoning **variants** — to OpenCode
automatically. Add a preset on the service and it appears in `/models`
without touching `opencode.jsonc`.

OpenCode's built-in model discovery covers only Ollama, LM Studio, and
vLLM; for any other OpenAI-compatible runtime its documentation
prescribes the custom-provider recipe with models listed by hand. This
plugin is the llama.cpp version of that recipe, and it stays current
while the service changes.

## What you get

- **Dynamic inventory** — the provider's model list comes from the
  service's `GET /models`, fetched at startup and refreshed on service
  events (router SSE) and by a periodic safety-net poll. A preset added
  or removed on the service appears or disappears in `/models` within
  one refresh cycle — no restart, no config edit.
- **Per-model config out of `opencode.jsonc`** — display names, limits,
  capabilities, and variants live in versioned plugin options
  (`overrides` / `aliases` / `defaults`), not the global config.
- **Template-derived model knowledge** — per-model capability flags,
  context limits, modalities, and thinking/reasoning **variants** come
  from `GET /props`, so a model whose chat template supports
  `reasoning_effort` gets a variant per level the service reports it
  maps (the structured fields, b11944 and later — older builds simply
  get no effort variants).
- **Read-only, non-blanking** — the plugin never causes a model to load
  and never publishes an empty list on a failed fetch; a service outage
  keeps showing the last known inventory, and the plugin never takes the
  OpenCode server down with it.

The service URL is **not** a plugin option. The plugin reads
`settings.baseURL` from the target provider's own config entry (it has
to exist anyway — that's how OpenCode talks to the service), so there is
exactly one source of truth. Provider-level `headers` (e.g.
`Authorization` for a router behind `--api-key`) are forwarded on every
request.

## Requirements

- **opencode v2** (the plugin runs *inside* the opencode server — no
  extra process).
- **A llama.cpp service** (`llama-server`, recent build) in either mode:
  **router mode** (multiple presets, each a child process) or a **plain
  single-instance server** (one model). The plugin needs a build that
  serves `GET /props` with `chat_template_caps` and the `/models`
  `data[]` list (all recent builds); without the caps object it degrades
  cleanly (no auto-variants, tools capability falls to the default).
  Effort variants additionally need the structured
  `reasoning_effort_levels` field added in b11944 — on older builds the
  plugin runs unchanged and simply emits no effort variants.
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
takes only a package spec, there is no options flag). That entry is
fine as-is only if your provider is named `llamacpp` (the default
`providerID`). Otherwise — or to override any other option — configure
the provider as usual and replace the entry with the object form:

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
      "options": { "providerID": "local-llama" }
    }
  ]
}
```

If models never appear with a bare entry, check the log for
`provider "llamacpp" not found or has no settings.baseURL; plugin is
inert` — the provider name doesn't match and the entry needs the
object form above.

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

**First boot.** The plugin re-seeds the provider from the inventory it
stored on its previous run, so the models are present in `/models`
immediately on restart. On a brand-new install (no stored inventory
yet) the provider starts with no models for up to ~1 s: the plugin
activates before the provider is fully registered, and the first
successful SSE-connect retry (or, without SSE, the first poll)
publishes them.

## Options

Set options in the `options` object of your plugin entry (see
[Install](#install)). If you're running from a checkout, you can
instead keep them in an `options.jsonc` file next to `src/index.ts` —
start from [`options.example.jsonc`](options.example.jsonc), which
documents the full option set, key by key. When both are present they
merge per key, with the `opencode.jsonc` value winning. A few of the
important ones:

| Key | Default | Description |
| --- | --- | --- |
| `providerID` | `"llamacpp"` | Provider key in `opencode.jsonc` whose inventory is managed; also the entry the plugin reads `settings.baseURL` from |
| `sse` / `refreshMs` | `true` / `30000` | The trigger pair: with SSE active, router events drive refreshes and the poll is the safety net that bounds staleness; on plain servers (or `sse: false`) the poll is the sole trigger |
| `includeUnloaded` / `disableUnloaded` | `true` / `false` | Policy for router presets with `status.value === "unloaded"`: selectable (a service with on-demand loading can serve them), visible-but-disabled, or hidden. Inert on plain single-instance servers |
| `excludeModels` | `"^models--"` | Discovered model names matching this regex (a JS regex source, `.test` semantics) are never registered — no props fetches, no props-cache entries, aliases targeting them are skipped. The default hides the `models--…` names the router assigns to models it discovers in the models directory rather than in the preset file (the Hugging Face cache layout `models--<org>--<repo>`); `null` disables the filter |
| `autoVariants` | `true` | Derive thinking/reasoning variants from `GET /props` — one effort variant per level the service reports (`reasoning_effort_levels`, b11944 and later) plus `no-think` when the template supports `enable_thinking`; `variantReasoningEfforts` restricts the emitted set, `noThinkVariant` toggles `no-think` |
| `propsForUnloaded` | `"never"` | `"never"` keeps the plugin read-only (props only for running models). `"autoload"` also fetches props for unloaded models — the router loads them on demand, which can LRU-evict the active model at `max_instances: 1`. Use only knowingly |
| `propsCache` | `true` | Persist the last-known per-model projection (whitelisted scalars only) so an unloaded model keeps its previously derived values; fresh props always win |
| `overrides` / `aliases` / `defaults` | `{}` / `{}` | Per-model overrides (keyed by model id), extra catalog entries aliasing a discovered model, and the fallback values — see [`options.example.jsonc`](options.example.jsonc) |

## llama.cpp service notes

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

Source layout: `src/discover.ts` (models list), `src/props.ts`
(whitelist props parse + cache helpers), `src/sse.ts` (frame parser,
coalescing scheduler, backoff), `src/map.ts` (inventory construction),
`src/options.ts`, `src/hash.ts`, `src/index.ts` (the only module that
touches `ctx` — lifecycle wiring).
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
