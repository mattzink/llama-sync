# AGENTS.md

This file provides guidance to agents when working in this repository.

## Stack

Single-package TypeScript plugin for **opencode v2** that keeps a
**live model inventory** for one or more custom OpenAI-compatible
providers backed by llama.cpp services (router or plain
single-instance `llama-server`); one plugin entry manages every
provider in its options map and provisions each provider's registry
record (OpenAI-compatible package, activation, service settings).
**No build step** — `package.json` `exports` point at
`./src/index.ts` and opencode (Bun runtime) loads the TS source
directly; pure, dependency-injected modules (`discover.ts`,
`props.ts`, `sse.ts`, `map.ts`, `options.ts`, `hash.ts`) unit-tested
with Vitest without an opencode runtime. `src/index.ts` is the only
module that touches `ctx` — it owns the per-provider lifecycle, the
per-provider HTTP connections (models/props fetches, the SSE stream),
the transform that provisions the provider records and publishes the
inventories, and the `ctx.storage` plumbing, and delegates everything
else to the pure core. `docs/design.md` is the canonical design doc —
the source of truth for *why* the code is shaped the way it is
(future work: `docs/futures.md`; testing: `docs/testing.md`).

## Commands

- **Toolchain (Node 26 + pnpm)**: managed via [`mise.toml`](mise.toml) —
  first-time setup: `mise trust && mise install && mise run setup`. CI
  uses `jdx/mise-action` to consume the same config.
- **Bumping the pnpm version**: the pnpm version is read from the
  `packageManager` field in `package.json` (via
  `idiomatic_version_file_enable_tools` in `mise.toml`) — after bumping
  that field, just run `mise install` to fetch and install the new
  version. Shims resolve the declared version on every invocation, so
  no reactivation, reshim, or other mise config change is needed; CI
  picks it up automatically.
- **Typecheck**: `pnpm typecheck` (`tsc --noEmit` over source and
  tests).
- **Tests**: `pnpm test` (Vitest, `vitest run` — all suites in
  `src/test/`). There is no build step and no E2E suite in CI; live
  verification is manual — a scratch opencode instance plus a local mock
  router (testing.md §3).
- **Publishing**: CI only — the trusted-publisher workflow
  (`.github/workflows/release.yml`) runs on a daily schedule
  (09:00 America/Denver) and on manual trigger; a release guard skips
  the run when nothing has merged since the last release tag. It
  publishes `<major>.<minor>.<n>` — `<n>` one past the highest patch
  already published under that base on npm, so failed and skipped runs
  leave no gaps — via npm trusted publishing (OIDC — no npm token or
  repo secret stored; the one-time trusted-publisher setup is already
  done, see README → Publishing), and creates a tagged GitHub release
  (`v<version>`) with a short install pointer + the commits since the
  previous release. `prepublishOnly` runs typecheck + tests as a guard.
  Do not run `npm publish` from a shell.

## Critical Patterns

- **No build step — ever**: the package ships TS source; do not add a
  `dist/`, bundler, or build script. Edits to `src/` are picked up by
  opencode on location reload (local-path plugin installs load
  `./src/index.ts` directly).
- **Pure modules + DI**: every module that is
  unit-tested is a pure function/class with its dependencies (the fetch
  implementation, timers, logging) injected — tests never touch the
  opencode runtime, the network, or the filesystem (see
  `src/test/map.test.ts` for the current idiom). `src/index.ts` is thin
  wiring by construction — keep it that way.
- **The opencode server must stay up**: the plugin never throws out of
  `setup(ctx)`; every failure path (bad options, fetch failure, storage
  failure, SSE failure) logs and degrades (design §9.1) while opencode
  itself keeps serving. It also **never blanks the inventory** — a
  failed fetch keeps the last-good stored inventory, and an empty list
  is published only on a successful fetch of a genuinely empty list.
  Follow this on any new failure mode.
- **Read-only by default**: the plugin never causes a model to load —
  props are fetched with `autoload=false` and only for running models
  (design §5 step 3). `propsForUnloaded: "autoload"` is the one opt-in,
  and it can LRU-evict the active model on `max_instances` routers.
  Keep the default `"never"`; any new code path that touches the
  service must be justified against this.
- **`chat_template` hygiene invariant (design §3.2)**: the `/props`
  `chat_template` (and `media_marker`) is an LLM-context hazard. Only
  the whitelisted projection may survive the parse boundary — bounded
  signals (the capability booleans, the modalities, the bounded
  effort-level name set). Never store, log, or return template text
  anywhere, including error messages (failure responses are reduced to
  `HTTP <status>: <error.message>`). The unit tests pin this against a
  fixture containing `__media__` — keep them green.
- **SSE is a change detector, never a data source** (design §3.3):
  events and (re)connects trigger the standard full refresh; the event
  payload is never used as data.
- **ESM imports require `.js` extensions**: all internal imports use the
  explicit `.js` suffix (TS source references `.js` not `.ts`).
- **The plugin API contract**: `@opencode/plugin` (pinned `2.4.2`) —
  the installed type definitions are the authoritative plugin API
  contract. When in doubt about a `Model.Info` field, the loader's
  local-directory resolution, or the SSE router surface, check
  `node_modules/@opencode/plugin` dist and the opencode source checkout
  (the local path is recorded in `docs/local.md` if present), and record
  the result in the affected `docs/design.md` section as current-state
  prose.
- **Code comments are self-contained**: source comments must not
  reference the docs (no `design §N`, no doc file names) or any other
  file — a comment has to make sense at the point of use, without opening
  anything else. If a comment needs the docs to be understood, the
  explanation belongs in the comment; cross-references belong in the
  docs, which may cite the code freely.
- **The root `index.ts` is a one-line re-export** of `./src/index.js`
  and must stay one line: it exists only because OpenCode resolves
  *local-directory* plugin entries to `<dir>/index.*` (it does not read
  `package.json` `exports` for that case); npm and git installs resolve
  through `exports["."]` and are unaffected (design §2.1).
- **Typecheck gotcha**: when piping `tsc` output (e.g. through `head`),
  use `set -o pipefail` first — otherwise the pipe masks `tsc`'s exit
  code and a broken build looks clean.

## Agent Rules

### Git

- **The user does all git commits and pushes manually.** Agents must
  never run `git commit`, `git push`, `git tag`, `git rebase`, or any
  other history-mutating git command. Prepare the working tree (stage
  nothing required — just make the changes), then tell the user exactly
  what to commit and push. Releases ride on the workflow's daily
  schedule (or a manual trigger), not on the push itself, so "ready to
  release" = "working tree complete, user pushes".
- `npm publish` is CI-only as well; do not run it from a shell.

### Environment boundaries

- **Never touch the user's daily opencode service** — the
  `opencode.service` systemd unit (port and config location recorded in
  `docs/local.md` if present) is the user's running service.
- The **verification service** is the llama.cpp router that live
  verification runs against (host and deployment flags in
  `docs/local.md` if present). It may also serve the machine's own chat
  traffic, so read-only probes are fine, but anything destructive —
  stopping the router, force-unloading or removing presets, props with
  `autoload=true` — needs the user's go-ahead first (testing.md §3.4,
  futures.md §1.1).
- Live verification runs on the **scratch instance** under the scratch
  root (testing.md §3.1; location in `docs/local.md` if present) —
  never on the daily service. The scratch is managed by
  `scripts/e2e-oc-server.mjs` and may be started, reloaded, and killed
  freely.
- Scratch state goes under the gitignored `tmp/` directory at the repo
  root, never in tracked directories.

### Local environment (git-ignored)

- `docs/local.md` is an optional, git-ignored file holding this
  machine's local dev environment specifics (the README's Development
  section documents what belongs there). If it exists, read it before
  any work that touches live servers, machine-specific values, or local
  reference checkouts, and keep it current when such facts change.
  Record stable layout and purpose (paths, roles, conventions), not
  volatile state (a checkout's current branch or fetched tags, live
  values that change with use) — volatile state goes stale fast and
  misleads readers who trust it over checking the live system. Never
  commit it.

### Architecture constraints

- **Plugin interface only**: solutions must live inside the existing
  opencode plugin `setup(ctx)` interface — no separate processes, no
  upstream opencode or llama.cpp changes, no standalone bin.
- **Inventory only**: the plugin manages the model *inventory*, not
  per-model request behavior — the mapped `Model.Info` deliberately
  sets no `settings`/`headers`/`body`/`package`/`family` (design
  §6.1), and the plugin performs no model load/unload control (no
  `POST /models/load` / `POST /models/unload`). It *does* provision the
  provider record (package, activation, `settings`, `headers` — design
  §7.1): those are provider-level defaults the user's own config entry
  overrides per key, not per-request fields.
- **One entry = every provider in the options map**: the options object
  maps provider id → options (a bare string is `{ url }` shorthand), and
  each id gets its own runtime, storage keys, and log prefix. A second
  provider is a second map key — no second `plugins` entry. The
  supervisor still collapses same-package entries to the last one
  (design §9.2), so a duplicate `llama-sync` entry is silently
  ineffective.

### Documentation updates

- **Docs are not notepads.** Every doc has one purpose (below); all doc
  changes MUST preserve it, land in the doc whose purpose covers the
  content, and be written in its register. The doc style is prose: no
  checkboxes, no strikethrough. **No exact test counts** either —
  describe the suites and what they cover, not a total.
- **No observation/verification dates.** A fact learned from debugging,
  live verification, or upstream research is stated in the present
  tense with no date attached — in docs and in source-code comments
  alike. The date is immaterial to the fact; a dated "(verified
  <date>)" note is discovery-log phrasing, not current-state prose.
  A date that is itself the fact (e.g. an upstream release's
  published date) is different and stays.
- **Machine-specific facts live only in `docs/local.md`.** Personal
  and dev-environment details — hostnames, ports, deployment flags,
  absolute paths on a machine (`/home/...`), personal account names,
  what is currently loaded or configured on a live service, local
  reference checkouts — never appear in any committed file (docs,
  README, AGENTS.md, source). Committed text names *roles*, not
  *instances*: the verification service, the scratch instance, the
  development machine — with the concrete values pointed at
  `docs/local.md` if present. Public project facts (the repository
  path in install commands, the npm package name, a model family used
  as a behavioral example) are not machine-specific and stay in place.
  If a learned fact is machine-specific, record it in `docs/local.md`
  rather than dropping it.
- [`docs/design.md`](docs/design.md) — the **current** design: the
  service surface (both modes), lifecycle, refresh algorithm, the
  mapping to `Model.Info`, configuration, persistence, and
  error/recovery/degradation — and *why* the code is shaped that way.
  Behavior, architecture, and service-surface changes MUST update it;
  new topics get a new §. It states what is true **now**, in present
  tense: fold learnings from debugging or live verification into the
  relevant section as current-state prose. Dated "findings" labels,
  discovery-log phrasing, and completed checklists do not belong there.
- [`docs/futures.md`](docs/futures.md) — **potential work only**: work
  candidates, gaps, upstream requests, open decisions. Durable facts
  (e.g. how a service behaves today) belong in design.md; futures items
  cross-reference them.
- [`docs/testing.md`](docs/testing.md) — **how to verify**: unit/
  static/CI, live verification, the scratch instance and mock router.
  Open verification checklists live here and are deleted wholesale when
  done, never ticked off.
- User-facing behavior (install, config, options, service notes) MUST
  update [`README.md`](README.md) and/or
  [`options.example.jsonc`](options.example.jsonc).

### Test execution

- After ANY code change, run `pnpm typecheck` and `pnpm test` before
  marking the task complete. Tests MUST pass — debug and fix root
  causes, never complete a task with failing tests.
- Changes that alter live behavior (refresh loop, SSE connection,
  props handling, mapping, options surface) should be verified against
  the verification service via the scratch instance
  (`scripts/e2e-oc-server.mjs`, testing.md §3) before asking the user
  to push.

### API validation

- All third-party library/framework/SDK usage MUST be validated using
  the **context7 MCP** tool before implementation. Never assume API
  signatures — verify against up-to-date documentation.
