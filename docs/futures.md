# Future work

This document covers **potential work** for `llama-sync`: live-verification
items that were deliberately not run, upstream changes that would simplify
or supersede parts of the design, and open decisions.

**Nothing in this document is planned or scheduled.** Every item carries a
blocker — a destructive test, a missing upstream feature, or a pending
decision — that makes it hard to do, or not worth doing, today. This is a
backlog of candidates (what *could* be done, and what stands in the way),
not a roadmap.

It is the forward-looking companion to [`design.md`](design.md), which
describes how the plugin works today. For installation and options, see
the [README](../README.md) and
[`options.example.jsonc`](../options.example.jsonc); for the test layers
and the live-verification harness, see
[`testing.md`](testing.md).

Endpoints and plugin-API facts are stated against llama.cpp **b11277**
(commit `eae11d221`) and the pinned
[`@opencode/plugin`](https://www.npmjs.com/package/@opencode/plugin)
`2.6.7` type definitions; where a fact depends on a newer build, the
build is named (the structured reasoning-effort fields are stated
against the b11944 line that added them).

---

## 1. Potential work items

### 1.1 Live-verification items not yet run

The live E2E checklist (testing.md §3) has one set of items that were
**deliberately not executed** against the live verification service:
stopping the router, and tests that need a local `llama-server`
binary. They are covered by the unit tests and the synthesized
plain-server fixtures (testing.md §1) instead; running them live would
close the gap between designed behavior and observed behavior for the
failure paths:

- **Outage** (checklist 1): stop the service → the model listing must
  keep showing the last-good inventory (no blanking, one warn per poll —
  design.md §8/§9.1). Blocker: stopping the verification service
  interrupts live work on it — it needs a deliberate window and the
  user's go-ahead (testing.md §3.4).
- **Recovery** (checklist 2): restart the service → the inventory
  reconciles on the next event/poll (design.md §5). Blocker: same as
  above.
- **Load-state flips + props cache** (checklist 3): load an unloaded
  preset (derived variants appear within one poll, cache seeds), let it
  sleep (props stay fresh), force-unload it (variants persist from the
  cache, no revert), remove the preset (entry gone, cache entry evicted)
  — the full §6.4 lifecycle observed live. Blocker: force-unloading and
  removing presets on the verification router is destructive to the
  running service.
- **Plain single-instance server** (checklist 4): a local
  `llama-server -m <small.gguf>` (no router) behind a scratch provider
  entry — one model with props-derived capabilities and variants,
  `limit.context` from props `n_ctx`, no 400s, and sleep behavior with
  cached props (design.md §3.4). Blocker: it needs a local
  `llama-server` binary and a small GGUF model; the path is exercised
  instead by the plain fixtures in the unit suites and the §3.4
  source-verified matrix.

The harness and the exact steps for each item are in testing.md §3;
nothing in the plugin code blocks on these items.

### 1.2 Upstream: OpenCode-native llama.cpp discovery

The plugin's premise is that OpenCode's built-in discovery does not
supply llama.cpp's service-derived inventory (design.md §1), so
llama.cpp needs a plugin. The built-in local providers (Ollama, LM
Studio, vLLM) are internal provider plugins on a shared local-provider
factory — one fixed provider ID per runtime, a default local origin, a
background poll (30-second default) with last-good-on-failure inventory
semantics, and a flat per-model mapping surface (id, name, family,
tools, vision, context limit). The factory offers no variants, no
aliases, no enabled policy, no persisted per-model state, and no event
stream — its discovery callback has no plugin context, so a persistent
connection does not fit the pattern.

OpenCode 2.6.7 adds config-driven gateway discovery on a core plugin:
`providers.<id>.discovery` with formats `openai`, `openrouter`, and
`litellm`. The `openai` format reads model ids from a plain `/models`
list (paged with `after` / `has_more`); `openrouter` and `litellm` also
read the metadata those gateways report (limits, modalities, tools,
reasoning efforts, cost), and `litellm` falls back from
`/v1/model/info` to a plain `/models` list. All formats match a listed
id against models.dev catalog entries where one exists. A llama.cpp
service can be listed through the `openai` format, but that path
publishes only ids: unknown ids get default capabilities (tools on,
text input), no `/props`-derived limits or capabilities, no derived
effort variants, no router load-state policy, no SSE-driven refresh,
and no persisted props or per-model options and aliases. It also needs
a `providers.<id>` config entry carrying `discovery`, and its provider
transform runs in the internal post stage after user plugin transforms:
enabling it on a provider `llama-sync` manages would have gateway
discovery overwrite each listed model after the plugin maps it (name,
capabilities, variants) and re-add ids the plugin excluded. The two
surfaces do not compose.

If OpenCode adds a native llama.cpp provider, the minimal form (the
model list plus context and capability limits) is a small addition in
the local-provider factory idiom, and the structured effort fields
(design.md §6.2) make even the variant mapping a direct read on builds
that carry them. A native implementation must handle two
llama.cpp-specific hazards deliberately: a props call with `autoload`
unset or true triggers a router load — LRU-evicting the active model at
`max_instances: 1` (design.md §3.2) — and the `chat_template` in the
props response is an LLM-context hazard that must not survive the parse
boundary (design.md §3.2).

What remains plugin-specific after native support: the persisted props
cache that keeps derived values on unloaded models across restarts
(design.md §8), the router's SSE-driven refresh between polls
(design.md §3.3), versioned per-model options instead of the global
config (design.md §7), and an arbitrary provider ID (a native provider
is pinned to one). No action today — watch the OpenCode provider docs.

### 1.3 dflash-style siblings as model speeds

The runtime catalog can mark a model as a *speed* of another:
`Model.Info.experimental.speed` (`{ base, id, faster }`) names the
same model served faster or slower, and clients with the
`model_speeds` experimental flag enabled offer it as a speed of the
base model — one entry in the picker with a speed selector — instead
of a separate entry per tier. A router that serves one checkpoint
through several presets (the dflash pattern: the same model through a
second backend) maps one-to-one onto this: each base/sibling pair
collapses into a single catalog entry with a speed, instead of two
rows.

Blockers: the field is marked experimental in the type definitions
this repo pins ("may change without compatibility guarantees"), the
client-side feature sits behind an experimental config flag, and
publishing speed tiers changes what the picker shows — so adopting
them needs an options-surface decision (per-model or global opt-in)
in `src/map.ts`, not just a field mapping. Revisit when `model_speeds`
stabilizes.

### 1.4 Provider default reasoning variant

`Model.Info.experimental.defaultVariant` names a variant id as the
model's provider-declared default effort; the desktop picker starts at
that variant when the user has no saved effort choice and otherwise
falls back to `medium` when the model offers it. Basalt's model list
already reports `reasoning.default_effort` per row (for example
`"high"` or `"medium"`), which the mapping currently leaves unread
(design.md §3.5); when it names one of the effort tiers derived from
`reasoning.supported_efforts`, it is a direct source for the field.
llama.cpp's `/props` exposes only the distinct effort levels (and the
rejected set), not a default; the template's default lives in template
text that the parse boundary discards (design.md §3.2), so a llama.cpp
default could come only from an explicit option.

Blockers: the field is marked experimental in the pinned type
definitions ("may change without compatibility guarantees"); it is only
valid when the reported default names one of the model's emitted
variants, so it interacts with `variantReasoningEfforts`,
`noThinkVariant`, `overrides`, and `extraVariants` (a removed variant
must not leave a dangling default, and Basalt's `"none"` tier is
represented by the `no-think` variant when `noThinkVariant` is on
rather than a `"none"` variant id), and there is no option surface yet
for an explicit llama.cpp default. No behavior change today —
`reasoning.default_effort` stays unmapped.

## 2. Items awaiting a decision

### 2.1 The `includeUnloaded: true` default

The default (unloaded router presets stay visible **and** selectable)
was chosen on the assumption that the router auto-loads on demand
(`models_autoload: true` on the verification service — verified), so a
chat to an unloaded preset succeeds and hiding the model would lose a
real one. It is inert on plain single-instance servers. If a deployment
runs a router with `models_autoload: false` and finds the selectable
unloaded presets confusing, the answer is the option
(`disableUnloaded: true` or `includeUnloaded: false`), not a default
flip — the default stays `true` unless evidence says otherwise.
