/**
 * llama-sync — OpenCode V2 plugin: dynamic model inventory for one or more
 * OpenAI-compatible inference providers (llama.cpp router/plain servers and
 * Basalt) driven by GET /models (+ GET /props for capabilities), with SSE
 * for engines that expose it and polling otherwise. One plugin entry
 * manages every provider in its options map.
 *
 * The plugin also provisions each provider's record — the
 * OpenAI-compatible package, an enabled activation, and the service
 * settings the options supply (url, headers) — so a provider needs no
 * entry in opencode.jsonc at all. OpenCode folds the user's own provider
 * config on top of the provisioned values (a config entry wins per key),
 * so the same options work with or without one. To stop managing a
 * provider, remove it from the options map; a providers.<id> config
 * entry without a matching map entry still works on its own (static
 * config, no live inventory).
 *
 * Lifecycle (once for the plugin, then per provider):
 *   1. resolve options: provider id → options (ctx.options ▸
 *      options.jsonc sibling ▸ built-ins); empty map → one error, inert
 *   2. per provider: read the stored inventory (previous run's output —
 *      the seed source)
 *   3. register the provider transform: provision each provider record
 *      and set each provider's inventory from its seed source (must exist
 *      before the first refresh publishes anything)
 *   4. per provider: first refresh (regardless of outcome)
 *   5. per provider: open SSE (router only; 404/405 → disabled for that
 *      provider's life)
 *   6. per provider: safety-net poll timer
 *   7. on config reload / plugin dispose: clear timers, close SSE
 *
 * Publishing: each provider's inventory is republished only when its
 * canonical hash (id/limit/capabilities/variants/enabled projection)
 * changes, then stored (ctx.storage, per provider) and announced via
 * ctx.provider.reload().
 */

import { readFileSync } from "node:fs";
import { Plugin, Provider, type Model } from "@opencode/plugin";
import {
  ctxSizeFromArgs,
  fetchModels,
  propsCall,
  isRecord,
  type EngineKind,
  type ModelEntry,
} from "./discover.js";
import { getEngine } from "./engines/index.js";
import { canonicalHash } from "./hash.js";
import {
  buildInventory,
  filterExcluded,
  selectProps,
  type DeriveContext,
} from "./map.js";
import { resolveOptions, type Options, type ProviderOptions } from "./options.js";
import {
  evictAndValidate,
  fetchProps,
  propsEqual,
  type ModelProps,
  type PropsCache,
} from "./props.js";
import {
  backoffDelay,
  connectOutcome,
  createFrameParser,
  createScheduler,
  parseSseEvent,
} from "./sse.js";

const TAG = "[llama-sync]";

/** The OpenAI-compatible AI-SDK package the provisioned records use. */
const AISDK_PACKAGE = "aisdk:@ai-sdk/openai-compatible";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** {base} + path, with duplicate slashes collapsed (trailing /v1 kept). */
function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
}

/**
 * llama.cpp registers /props and /models/sse at the server root; a base
 * URL configured with a trailing /v1 must be stripped for those endpoints.
 */
function rootUrl(base: string): string {
  return base.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
}

/**
 * The OpenAI-compatible package appends /chat/completions to settings.baseURL,
 * and both engines serve their OpenAI routes under /v1. The url option is
 * canonical without /v1, so the provisioned chat base URL always ends in /v1.
 */
function apiBaseUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** options.jsonc sibling of src/index.ts (published in the npm package). */
function readOptionsFile(): string | null {
  try {
    return readFileSync(new URL("./options.jsonc", import.meta.url), "utf8");
  } catch {
    return null;
  }
}

interface StoredInventory {
  hash: string;
  models: unknown[];
  at: number;
}

/** The value type of ctx.storage.set — structural JSON (no effect import needed). */
type JsonValue = Parameters<Plugin.Context["storage"]["set"]>[1];

async function loadStored(
  ctx: Plugin.Context,
  providerID: string,
  warn: (msg: string) => void,
): Promise<Model.Info[]> {
  try {
    const v = await ctx.storage.get(`inventory:${providerID}`);
    if (isRecord(v) && Array.isArray(v["models"])) {
      return v["models"] as Model.Info[];
    }
  } catch (e) {
    warn(`could not read stored inventory: ${errorMessage(e)}`);
  }
  return [];
}

async function loadPropsCache(
  ctx: Plugin.Context,
  providerID: string,
  warn: (msg: string) => void,
): Promise<PropsCache> {
  try {
    const v = await ctx.storage.get(`props-cache:${providerID}`);
    if (isRecord(v)) {
      const out: PropsCache = {};
      for (const [id, raw] of Object.entries(v)) {
        if (isRecord(raw) && isRecord(raw["props"])) {
          out[id] = {
            at: typeof raw["at"] === "number" ? raw["at"] : 0,
            props: raw["props"] as unknown as ModelProps,
            // entries persisted before this field existed load as null and
            // are rewritten with the current arg on the next fresh fetch
            ctxSize: typeof raw["ctxSize"] === "number" ? raw["ctxSize"] : null,
          };
        }
      }
      return out;
    }
  } catch (e) {
    warn(`could not read props cache: ${errorMessage(e)}`);
  }
  return {};
}

/** Bounded fan-out helper for props fetches (concurrency 2). */
async function runPool<T>(items: readonly T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const n = Math.min(size, items.length);
  const workers = Array.from({ length: n }, async () => {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) return;
      await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
}

/** Everything the refresh loop, the SSE connection, and cleanup need per provider. */
interface ProviderRuntime {
  id: string;
  opts: Options;
  /** The models the transform closure publishes (seed → refreshed). */
  source: { models: Model.Info[] };
  warn: (msg: string) => void;
  error: (msg: string) => void;
  refresh: () => Promise<void>;
  connectSse: () => Promise<void>;
  cleanup: () => void;
}

function createProviderRuntime(
  ctx: Plugin.Context,
  id: string,
  opts: Options,
  seed: Model.Info[],
): ProviderRuntime {
  const warn = (msg: string) => console.warn(`${TAG} ${id}: ${msg}`);
  const error = (msg: string) => console.error(`${TAG} ${id}: ${msg}`);
  const log = (msg: string) => console.log(`${TAG} ${id}: ${msg}`);
  const dctx: DeriveContext = { warn, error };

  // --- seed source (previous run's stored inventory) ----------------------
  let lastHash: string | null = canonicalHash(seed);
  const source = { models: seed };

  // --- provider lookup -----------------------------------------------------
  // The record this plugin provisioned, with the user's own provider config
  // merged on top by OpenCode (config wins per key). Re-read on every poll
  // and on every SSE connect: a config edit takes effect on the next cycle.
  // Effective URL: the record's settings.baseURL ▸ the url option.
  let providerNullStreak = 0;
  const readProvider = async (): Promise<{ baseURL: string; headers: Record<string, string> } | null> => {
    let baseURL: string | null = null;
    const headers: Record<string, string> = {};
    try {
      const res = await ctx.provider.get({ providerID: Provider.ID.make(id) });
      const data = res.data;
      if (isRecord(data)) {
        const settings = isRecord(data.settings) ? data.settings : {};
        const fromSettings = settings["baseURL"];
        if (typeof fromSettings === "string" && fromSettings !== "") baseURL = fromSettings;
        if (isRecord(data.headers)) {
          for (const [k, v] of Object.entries(data.headers)) {
            if (typeof v === "string") headers[k] = v;
          }
        }
      }
    } catch {
      // unreadable record: the url option below still applies
    }
    if (baseURL === null && opts.url !== null) baseURL = opts.url;
    if (baseURL === null) return null;
    return { baseURL, headers };
  };

  // --- refresh -------------------------------------------------------------
  let inFlight = false;
  let pendingRefresh = false;
  let activeEngine: EngineKind = opts.engine === "auto" ? "llamacpp" : opts.engine;

  const refresh = async (): Promise<void> => {
    if (inFlight) {
      pendingRefresh = true;
      return;
    }
    inFlight = true;
    try {
      const prov = await readProvider();
      if (!prov) {
        // The user's own provider config is folded onto the record by a
        // later activation stage, so the very first read(s) can predate it;
        // a missing URL is only a misconfiguration once it has persisted
        // across a cycle (the next refresh, ~1 s later via the SSE catch-up
        // or the poll timer).
        providerNullStreak += 1;
        if (providerNullStreak === 2) {
          error("no service URL (no url option and no settings.baseURL in the provider record); provider is inert");
        }
        return;
      }
      providerNullStreak = 0;

      // 1. model list (excludeModels filters at the parse boundary: an
      //    excluded id is absent for the rest of the refresh — no props
      //    call, no props-cache entry, stale cache entries evict)
      const listUrl = joinUrl(prov.baseURL, opts.modelsPath);
      const fetched = await fetchModels(listUrl, prov.headers, opts.timeoutMs, opts.engine);
      if (fetched === null) {
        warn(`GET ${listUrl} failed; keeping last good inventory`);
        return;
      }
      activeEngine = fetched.engine;
      const entries = filterExcluded(fetched.entries, opts.excludeModels);

      // 2. props for eligible entries (concurrency 2)
      const root = rootUrl(prov.baseURL);
      const persisted: PropsCache = opts.propsCache ? await loadPropsCache(ctx, id, warn) : {};
      const freshProps = new Map<string, ModelProps>();
      const calls: { entry: ModelEntry; url: string }[] = [];
      for (const e of entries) {
        const call = propsCall(e, opts, activeEngine);
        if (!call) continue;
        const autoload = call.autoload ? "true" : "false";
        calls.push({
          entry: e,
          url: `${joinUrl(root, opts.propsPath)}?model=${encodeURIComponent(e.id)}&autoload=${autoload}`,
        });
      }
      await runPool(calls, 2, async (c) => {
        const res = await fetchProps(c.url, prov.headers, opts.timeoutMs);
        if (res.props) freshProps.set(c.entry.id, res.props);
        else warn(`props for "${c.entry.id}": ${res.error}`);
      });

      // 3. props cache: write fresh, then evict/validate
      const ctxSizes = new Map<string, number | null>();
      for (const e of entries) ctxSizes.set(e.id, e.status ? ctxSizeFromArgs(e.status.args) : null);
      let dirty = false;
      const now = Date.now();
      for (const [id2, props] of freshProps) {
        const old = persisted[id2];
        const ctxSize = ctxSizes.get(id2) ?? null;
        // rewrite on a content change or a recorded-arg change, so an entry
        // predating the ctxSize field picks it up within one poll
        if (!old || !propsEqual(old.props, props) || (old.ctxSize ?? null) !== ctxSize) {
          persisted[id2] = { at: now, props, ctxSize };
          dirty = true;
        }
      }
      const validated = evictAndValidate(persisted, ctxSizes);
      if (validated.dirty) dirty = true;
      const cache = validated.cache;
      if (dirty && opts.propsCache) {
        try {
          await ctx.storage.set(`props-cache:${id}`, cache as unknown as JsonValue);
        } catch (e) {
          warn(`could not persist props cache: ${errorMessage(e)}`);
        }
      }

      // 4. map + publish on change only
      const propsFor = new Map<string, ModelProps>();
      for (const e of entries) {
        const p = selectProps(e.id, freshProps, cache);
        if (p) propsFor.set(e.id, p);
      }
      const models = buildInventory(entries, propsFor, opts, dctx, activeEngine);
      const hash = canonicalHash(models);
      if (hash === lastHash) return;
      lastHash = hash;
      source.models = models;
      try {
        const stored: StoredInventory = { hash, models, at: now };
        await ctx.storage.set(`inventory:${id}`, stored as unknown as JsonValue);
      } catch (e) {
        warn(`could not persist inventory: ${errorMessage(e)}`);
      }
      await ctx.provider.reload();
      log(`published ${models.length} model(s)`);
    } catch (e) {
      error(`refresh failed: ${errorMessage(e)}`);
    } finally {
      inFlight = false;
      if (pendingRefresh) {
        pendingRefresh = false;
        void refresh().catch((e) => error(`refresh failed: ${errorMessage(e)}`));
      }
    }
  };

  // --- SSE (after the first refresh attempt) ------------------------------
  const scheduler = createScheduler({
    now: () => Date.now(),
    run: () => refresh(),
  });
  let sseClosed = false;
  let sseAttempts = 0;
  let sseRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let sseAbort: AbortController | null = null;

  const sseConnect = async (): Promise<void> => {
    if (sseClosed) return;
    if (!getEngine(activeEngine).supportsSse) return;
    const prov = await readProvider();
    if (!prov) {
      // No URL yet: the stream never opened, so no "closed" warning — the
      // refresh-side streak owns the misconfiguration log.
      sseScheduleRetry(true);
      return;
    }
    const ac = new AbortController();
    sseAbort = ac;
    try {
      const res = await fetch(joinUrl(rootUrl(prov.baseURL), "/models/sse"), {
        headers: { accept: "text/event-stream", ...prov.headers },
        signal: ac.signal,
      });
      const outcome = connectOutcome(res.status, res.headers.get("content-type"));
      if (outcome === "disabled") {
        warn(`GET /models/sse returned HTTP ${res.status}; SSE disabled for this service (polling continues)`);
        return;
      }
      if (outcome !== "open" || !res.body) {
        if (!sseClosed) warn(`SSE connect failed (HTTP ${res.status}); retrying`);
        sseScheduleRetry();
        return;
      }
      sseAttempts = 0;
      log("SSE stream connected");
      // (re)connect is a change signal: one catch-up refresh
      scheduler.request();
      const parser = createFrameParser();
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        if (sseClosed) break;
        const payloads = parser.feed(decoder.decode(chunk, { stream: true }));
        for (const payload of payloads) {
          if (parseSseEvent(payload)) scheduler.request();
        }
      }
      if (!sseClosed) sseScheduleRetry(); // clean end → reconnect
    } catch {
      if (!sseClosed && ac.signal.aborted === false) sseScheduleRetry();
    }
  };

  const sseScheduleRetry = (silent = false): void => {
    if (sseClosed) return;
    sseAttempts += 1;
    if (sseAttempts === 1 && !silent) warn("SSE stream closed; reconnecting");
    sseRetryTimer = setTimeout(() => {
      void sseConnect();
    }, backoffDelay(sseAttempts));
  };

  return {
    id,
    opts,
    source,
    warn,
    error,
    refresh,
    connectSse: sseConnect,
    cleanup: () => {
      sseClosed = true;
      if (sseRetryTimer) clearTimeout(sseRetryTimer);
      sseAbort?.abort();
    },
  };
}

export default Plugin.define({
  id: "llama-sync",
  async setup(ctx) {
    const error = (msg: string) => console.error(`${TAG} ${msg}`);
    const log = (msg: string) => console.log(`${TAG} ${msg}`);

    // --- options -----------------------------------------------------------
    let fileText: string | null;
    try {
      fileText = readOptionsFile();
    } catch (e) {
      error(`could not read options.jsonc: ${errorMessage(e)}`);
      fileText = null;
    }
    let resolved: Record<string, ProviderOptions>;
    try {
      resolved = resolveOptions(ctx.options, fileText);
    } catch (e) {
      error(`options.jsonc is malformed (${errorMessage(e)}); using ctx.options + built-in defaults`);
      resolved = resolveOptions(ctx.options, null);
    }
    if (Object.keys(resolved).length === 0) {
      error("no providers configured: options must map each provider id to its options (or a bare base URL); plugin is inert");
      return;
    }

    // --- per-provider runtimes (seed = previous run's stored inventory) ----
    const runtimes: ProviderRuntime[] = [];
    for (const [id, providerOpts] of Object.entries(resolved)) {
      const seed = await loadStored(ctx, id, (msg) => console.warn(`${TAG} ${id}: ${msg}`));
      runtimes.push(createProviderRuntime(ctx, id, { ...providerOpts, providerID: id }, seed));
    }
    // One line per runtime (opencode instantiates the plugin once per
    // live location): the location identifies which runtime logged it,
    // and the count is the stored inventory that seeds the transform
    // before the first refresh runs.
    const seeded = runtimes.reduce((n, rt) => n + rt.source.models.length, 0);
    log(`loaded at ${ctx.location.directory}: ${seeded} cached model entr${seeded === 1 ? "y" : "ies"}`);

    // transform registration MUST precede the first refresh: the editor
    // closure reads each source.models, and a mid-refresh publish must
    // never race an unregistered transform.
    await ctx.provider.transform((editor) => {
      for (const rt of runtimes) {
        // Provision the provider record: the OpenAI-compatible package, an
        // enabled activation, and the service settings the options supply.
        // OpenCode folds the user's own provider config on top afterwards
        // (a config entry wins per key), so the provisioned values are
        // defaults, not a lock-in.
        editor.update(rt.id, (p) => {
          p.package = AISDK_PACKAGE;
          p.activation = "enabled";
          if (rt.opts.url !== null) {
            p.settings = { ...(p.settings ?? {}), baseURL: apiBaseUrl(rt.opts.url) };
          }
          if (Object.keys(rt.opts.headers).length > 0) {
            p.headers = { ...(p.headers ?? {}), ...rt.opts.headers };
          }
        });
        editor.models.set(rt.id, rt.source.models);
      }
    });

    // --- first refresh, SSE, timers (per provider) -------------------------
    const firstRefreshes = runtimes.map((rt) =>
      rt.refresh().catch((e) => rt.error(`refresh failed: ${errorMessage(e)}`)),
    );
    await Promise.all(firstRefreshes);

    const timers: Array<ReturnType<typeof setInterval>> = [];
    for (const rt of runtimes) {
      if (rt.opts.sse) void rt.connectSse();
      timers.push(
        setInterval(() => {
          void rt.refresh().catch((e) => rt.error(`refresh failed: ${errorMessage(e)}`));
        }, rt.opts.refreshMs),
      );
    }

    return () => {
      for (const t of timers) clearInterval(t);
      for (const rt of runtimes) rt.cleanup();
    };
  },
});
