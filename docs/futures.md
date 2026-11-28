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

Endpoint and plugin-API facts are stated against llama.cpp **b11277**
(commit `eae11d221`) and the pinned
[`@opencode/plugin`](https://www.npmjs.com/package/@opencode/plugin)
`^2.0.20` type definitions.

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

- **Outage** (checklist 7): stop the service → the model listing must
  keep showing the last-good inventory (no blanking, one warn per poll —
  design.md §8/§9.1). Blocker: stopping the verification service
  interrupts live work on it — it needs a deliberate window and the
  user's go-ahead (testing.md §3.4).
- **Recovery** (checklist 8): restart the service → the inventory
  reconciles on the next event/poll (design.md §5). Blocker: same as
  above.
- **Load-state flips + props cache** (checklist 10): load an unloaded
  preset (derived variants appear within one poll, cache seeds), let it
  sleep (props stay fresh), force-unload it (variants persist from the
  cache, no revert), remove the preset (entry gone, cache entry evicted)
  — the full §6.4 lifecycle observed live. Blocker: force-unloading and
  removing presets on the verification router is destructive to the
  running service.
- **Plain single-instance server** (checklist 11): a local
  `llama-server -m <small.gguf>` (no router) behind a scratch provider
  entry — one model with props-derived capabilities and variants,
  `limit.context` from props `n_ctx`, no 400s, and sleep behavior with
  cached props (design.md §3.5). Blocker: it needs a local
  `llama-server` binary and a small GGUF model; the path is exercised
  instead by the plain fixtures in the unit suites and the §3.5
  source-verified matrix.

The harness and the exact steps for each item are in testing.md §3;
nothing in the plugin code blocks on these items.

### 1.2 Upstream: a structured reasoning-effort field (llama.cpp)

The two-stage effort derivation (design.md §6.2) — static template
pattern reads plus a one-time no-inference render probe — exists because
llama.cpp exposes **no structured field** for which `reasoning_effort`
levels a chat template actually maps, and literal presence in the jinja
is not support (deprecated aliases, `raise_exception` guards). A
structured field on `GET /props` or `GET /models` (the supported level
set, and the default) would let the plugin drop the probe, the static
extraction, and the `effortSource`/`probeUnsupported` bookkeeping in one
stroke, and would remove the probe's wake-gating complication entirely.

Blocker: no such field in b11277; the template remains the only source
of truth. If llama.cpp ships one, this is a simplification, not a
behavior change.

### 1.3 Upstream: OpenCode-native llama.cpp discovery

The plugin's premise is that OpenCode's built-in model discovery covers
only Ollama, LM Studio, and vLLM (design.md §1), so llama.cpp needs the
custom-provider recipe with a plugin. If OpenCode adds native llama.cpp
discovery (a built-in router/`llama-server` provider), the inventory
role of this plugin shrinks to what the built-in does not offer:
versioned per-model overrides, aliases, and the template-derived
variants. No action today — watch the OpenCode provider docs.

### 1.4 One entry managing several providers

Today one plugin entry manages exactly one `providerID`; managing two
llama.cpp providers takes two `plugins` entries with different options
(each with its own props cache and inventory row). A `providerIDs: []`
form would tidy multi-service machines. Blocker: no current machine has
two of them — the repeated-entry form works and the option surface stays
flat; revisit if a real deployment asks for it.

## 2. Items awaiting a decision

### 2.1 Switch the dev entry to the published spec

The npm package is published (`1.0.x`, CI-published on push to main),
but the live plugin entry on the development machine still loads the
plugin from the **local checkout** (a `"package": "<local path>"`
development entry — `docs/local.md` if present records the current one).
Switching it to `"llama-sync"` (plus `opencode service restart`) moves
that machine onto the registry build. It is a one-line edit,
deliberately left to the user: the dev entry loads `src/` live (every
edit picked up on reload), which is what development needs; the
decision is when to stop developing from the checkout.

### 2.2 The `includeUnloaded: true` default

The default (unloaded router presets stay visible **and** selectable)
was chosen on the assumption that the router auto-loads on demand
(`models_autoload: true` on the verification service — verified), so a
chat to an unloaded preset succeeds and hiding the model would lose a
real one. It is inert on plain single-instance servers. If a deployment
runs a router with `models_autoload: false` and finds the selectable
unloaded presets confusing, the answer is the option
(`disableUnloaded: true` or `includeUnloaded: false`), not a default
flip — the default stays `true` unless evidence says otherwise.
