/**
 * Discovery: fetch + defensive parse of GET {baseURL}{modelsPath}.
 *
 * The endpoint is an OpenAI-compatible list enriched by the engine behind
 * it (llama.cpp router/plain or Basalt). Both expose `data[]` rows; the
 * parser resolves the engine and retains only the minimal projection the
 * mapping needs. Verbose fields such as llama.cpp's `status.preset` TOML,
 * `args` beyond `--ctx-size`, Basalt's `kv`/`basalt` cards, and provider
 * markers never survive past this boundary.
 */

import {
  getEngine,
  resolveEngine,
  type EngineKind,
  type EngineOption,
} from "./engines/index.js";
import type { ModelRowExtras, ReasoningInfo } from "./engines/types.js";

export type { EngineKind, EngineOption };

export interface ModelStatus {
  value: string;
  /** Router-only argv; plain-server entries have no status at all. */
  args: string[];
}

export interface ModelEntry {
  id: string;
  aliases: string[];
  tags: string[];
  /** Unix seconds (list-build time in both modes, not a release date). 0 when absent. */
  created: number;
  /** Absent on plain single-instance servers (the model is loaded by construction). */
  status?: ModelStatus;
  /** Router-only. */
  architecture?: { input_modalities: string[]; output_modalities: string[] };
  /** meta.n_ctx only (plain entries always; router entries while the child runs). */
  meta?: { n_ctx: number };
  /** Normalized list-level reasoning tiers (Basalt; absent on llama.cpp). */
  reasoning?: ReasoningInfo;
  /** Basalt's sleep flag (independent of load status; not an unloaded state). */
  asleep?: boolean;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const strArray = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;

export interface ModelsResult {
  engine: EngineKind;
  entries: ModelEntry[];
}

export function parseModelsResponse(
  json: unknown,
  engineOption: EngineOption = "auto",
): ModelsResult | null {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const data = (json as Record<string, unknown>)["data"];
  if (!Array.isArray(data)) return null;
  const rows = data.filter(
    (raw): raw is Record<string, unknown> & { id: string } =>
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      typeof raw["id"] === "string" &&
      raw["id"] !== "",
  );
  const engine = resolveEngine(engineOption, rows);
  const profile = getEngine(engine);
  const out: ModelEntry[] = [];
  for (const r of rows) {
    const e: ModelEntry = {
      id: r["id"],
      aliases: strArray(r["aliases"]) ?? [],
      tags: strArray(r["tags"]) ?? [],
      created:
        typeof r["created"] === "number" && Number.isFinite(r["created"]) ? r["created"] : 0,
    };
    const status = r["status"];
    if (typeof status === "object" && status !== null && !Array.isArray(status)) {
      const s = status as Record<string, unknown>;
      if (typeof s["value"] === "string") {
        e.status = { value: s["value"], args: strArray(s["args"]) ?? [] };
      }
    }
    const arch = r["architecture"];
    if (typeof arch === "object" && arch !== null && !Array.isArray(arch)) {
      const a = arch as Record<string, unknown>;
      const input = strArray(a["input_modalities"]);
      const output = strArray(a["output_modalities"]);
      if (input || output) {
        e.architecture = { input_modalities: input ?? [], output_modalities: output ?? [] };
      }
    }
    const meta = r["meta"];
    if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
      const m = meta as Record<string, unknown>;
      if (typeof m["n_ctx"] === "number" && Number.isFinite(m["n_ctx"]) && m["n_ctx"] > 0) {
        e.meta = { n_ctx: m["n_ctx"] };
      }
    }
    const extras: ModelRowExtras = profile.parseRowExtras(r);
    if (extras.reasoning) e.reasoning = extras.reasoning;
    if (extras.asleep !== undefined) e.asleep = extras.asleep;
    out.push(e);
  }
  return { engine, entries: out };
}

export function parseModelsList(
  json: unknown,
  engineOption: EngineOption = "auto",
): ModelEntry[] | null {
  return parseModelsResponse(json, engineOption)?.entries ?? null;
}

export interface HttpOutcome {
  /** 0 = network error / timeout (no HTTP response at all). */
  status: number;
  /** Parsed JSON body when the response had a JSON body; null otherwise. */
  json: unknown | null;
}

/**
 * Bounded fetch with timeout. Never throws: network failures and non-JSON
 * bodies all reduce to status/json fields. Response bodies are parsed but
 * only ever read through whitelisting helpers (never logged whole).
 */
export async function fetchHttp(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  init?: { method?: string; body?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<HttpOutcome> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: init?.method ?? "GET",
      headers: {
        accept: "application/json",
        ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: init?.body,
      signal: ac.signal,
    });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      // non-JSON body — leave json null
    }
    return { status: res.status, json };
  } catch {
    return { status: 0, json: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Bounded server error text: `error.message` (or top-level `message`) only. */
export function errorBodyMessage(json: unknown): string {
  if (typeof json === "object" && json !== null && !Array.isArray(json)) {
    const r = json as Record<string, unknown>;
    const err = r["error"];
    if (typeof err === "object" && err !== null) {
      const em = (err as Record<string, unknown>)["message"];
      if (typeof em === "string") return em;
    }
    if (typeof r["message"] === "string") return r["message"];
  }
  return "unknown error";
}

export async function fetchModels(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  engineOption: EngineOption = "auto",
  fetchImpl: typeof fetch = fetch,
): Promise<ModelsResult | null> {
  const out = await fetchHttp(url, headers, timeoutMs, undefined, fetchImpl);
  if (out.status < 200 || out.status >= 300) return null;
  return parseModelsResponse(out.json, engineOption);
}

/** `--ctx-size <n>` from a router status argv. null when absent or malformed. */
export function ctxSizeFromArgs(args: readonly string[] | undefined): number | null {
  if (!args) return null;
  const i = args.indexOf("--ctx-size");
  if (i === -1) return null;
  const v = args[i + 1];
  if (typeof v !== "string") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Status classification is engine-specific: llama.cpp treats loaded/sleeping
 * and status-less plain entries as running, while Basalt treats loaded and
 * unloaded rows as props-safe and counts `failed` under the unloaded policy.
 */
export function isRunningStatus(e: ModelEntry, engine: EngineKind = "llamacpp"): boolean {
  return getEngine(engine).isRunning(e);
}

export function isUnloadedStatus(e: ModelEntry, engine: EngineKind = "llamacpp"): boolean {
  return getEngine(engine).isUnloaded(e);
}

/**
 * Which entries get a GET /props call this poll, and with which `autoload`.
 * null = skip (no running child, transient state, or failed start).
 */
export function propsCall(
  e: ModelEntry,
  opts: { propsForUnloaded: "never" | "autoload" },
  engine: EngineKind = "llamacpp",
): { autoload: boolean } | null {
  return getEngine(engine).propsCall(e, opts);
}
