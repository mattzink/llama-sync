/**
 * Plugin option resolution: ctx.options ▸ options.jsonc sibling file ▸
 * built-in defaults, per provider.
 *
 * The options object is a map from provider id to that provider's options —
 * one plugin entry manages every provider in the map. A bare string value
 * is shorthand for `{ url }`.
 *
 * Legacy form: an object with a string `providerID` key is read as one
 * provider's entry — the id from that key, the remaining keys as its
 * options — so option sets written before the map form keep working. The
 * detection is per source, so a legacy file and a map-form ctx.options (or
 * vice versa) both resolve.
 *
 * Per provider, resolution is per key (shallow): a key's value comes from
 * the highest-priority source that provides a valid value for it. A few
 * object-valued keys merge per leaf instead, because a partial user entry
 * must not clobber the other source's sub-values:
 *   - `headers`: per header key (ctx ▸ file)
 *   - `defaults`: built-in ▸ file ▸ ctx, per leaf (limit.context, …)
 *   - `overrides`: per model id, then per field (ctx ▸ file)
 *   - `aliases`: per alias key (ctx ▸ file)
 *
 * Invalid values for a key fall back to the next source (no throw), except
 * a malformed JSONC file, which throws so the caller can log and re-resolve
 * without it. A provider entry whose value is neither a string nor an
 * object is skipped entirely.
 */

import type { EngineOption } from "./engines/types.js";

export interface VariantInput {
  id: string;
  settings?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface ModelOverride {
  name?: string;
  limit?: { context?: number; output?: number };
  capabilities?: { tools?: boolean; input?: string[]; output?: string[] };
  variants?: VariantInput[];
  extraVariants?: VariantInput[];
  disabled?: boolean;
}

/** Alias value: the target model id, or an object form with per-alias overrides. */
export type AliasSpec = string | (ModelOverride & { model: string });

export interface ModelDefaults {
  limit: { context: number; output: number };
  capabilities: { tools: boolean; input: string[]; output: string[] };
  variants: VariantInput[];
}

/**
 * Per-provider options as written by the user. The provider id is the map
 * key, not a field — the resolved effective options add it as
 * `providerID` (`Options`).
 */
export interface ProviderOptions {
  /**
   * The service's base URL (http/https). The root form (no trailing /v1)
   * is canonical — /props and /models/sse are served at the root — and a
   * trailing /v1 is tolerated and stripped where needed. The provisioned
   * provider record's settings.baseURL ends in /v1 for OpenAI-compatible
   * chat. Null: the provider record's settings.baseURL (a user config
   * entry) is the URL source instead.
   */
  url: string | null;
  /**
   * Which backend engine the service runs. `auto` detects from each
   * /models response (Basalt rows carry an `owned_by: "basalt"` /
   * `reasoning` shape); `llamacpp` or `basalt` forces one when a proxy
   * hides the markers or the detection must be deterministic.
   */
  engine: EngineOption;
  /**
   * Headers sent on the plugin's own requests — and, via the provider
   * record the plugin provisions, on OpenCode's chat requests too. E.g.
   * `Authorization` for a router behind `--api-key`.
   */
  headers: Record<string, string>;
  modelsPath: string;
  propsPath: string;
  includeUnloaded: boolean;
  disableUnloaded: boolean;
  /**
   * JS regex source matched against the discovered model id: entries that
   * match are excluded from the inventory entirely (no props calls, no
   * props-cache entries, aliases targeting them skipped). null = no
   * exclusion.
   */
  excludeModels: string | null;
  refreshMs: number;
  sse: boolean;
  timeoutMs: number;
  autoVariants: boolean;
  variantReasoningEfforts: string[] | null;
  noThinkVariant: boolean;
  defaults: ModelDefaults;
  overrides: Record<string, ModelOverride>;
  aliases: Record<string, AliasSpec>;
  propsForUnloaded: "never" | "autoload";
  propsCache: boolean;
}

/**
 * Effective per-provider options: the user-facing options plus the
 * provider id (the map key). This is the shape the pure core modules
 * (map.ts, props.ts, discover.ts) consume.
 */
export interface Options extends ProviderOptions {
  providerID: string;
}

export const BUILTIN_PROVIDER_OPTIONS: ProviderOptions = {
  url: null,
  engine: "auto",
  headers: {},
  modelsPath: "/models",
  propsPath: "/props",
  includeUnloaded: true,
  disableUnloaded: false,
  // The router's models-directory scan registers a subdirectory under its
  // own name; llama.cpp's Hugging Face cache layout names those directories
  // `models--<org>--<repo>`, so models discovered outside the preset file
  // appear with that prefix.
  excludeModels: "^models--",
  refreshMs: 30000,
  sse: true,
  timeoutMs: 5000,
  autoVariants: true,
  variantReasoningEfforts: null,
  noThinkVariant: true,
  defaults: {
    limit: { context: 160000, output: 32768 },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
  },
  overrides: {},
  aliases: {},
  propsForUnloaded: "never",
  propsCache: true,
};

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isPosInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0;
const isStrArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isPropForUnloaded = (v: unknown): v is "never" | "autoload" =>
  v === "never" || v === "autoload";
const isEngineOption = (v: unknown): v is EngineOption =>
  v === "auto" || v === "llamacpp" || v === "basalt";

/** A service base URL: http(s) with something after the scheme. */
const isHttpUrl = (v: unknown): v is string =>
  typeof v === "string" && /^https?:\/\/\S+$/.test(v);

/** A JS regex source that compiles. */
const isRegexSource = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  try {
    new RegExp(v);
    return true;
  } catch {
    return false;
  }
};

/** excludeModels value: a compilable regex source, or explicit null (no exclusion). */
const isExclusion = (v: unknown): v is string | null => v === null || isRegexSource(v);

/**
 * Tiny JSONC stripper: removes // and /* … *\/ comments (string-aware) and
 * trailing commas before } / ]. No dependency; sufficient for a hand-written
 * options file.
 */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const n = text[i + 1];
    if (lineComment) {
      if (c === "\n") {
        lineComment = false;
        out += c;
      }
      continue;
    }
    if (blockComment) {
      if (c === "*" && n === "/") {
        blockComment = false;
        i++;
      } else if (c === "\n") {
        out += c;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        if (i + 1 < text.length) {
          out += n!;
          i++;
        }
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && n === "/") {
      lineComment = true;
      i++;
      continue;
    }
    if (c === "/" && n === "*") {
      blockComment = true;
      i++;
      continue;
    }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function validateVariant(v: unknown): VariantInput | null {
  if (!isRecord(v) || !isString(v["id"])) return null;
  const out: VariantInput = { id: v["id"] };
  if (isRecord(v["settings"])) out.settings = { ...v["settings"] };
  if (isRecord(v["headers"])) {
    const h: Record<string, string> = {};
    for (const [k, x] of Object.entries(v["headers"])) if (typeof x === "string") h[k] = x;
    out.headers = h;
  }
  if (isRecord(v["body"])) out.body = { ...v["body"] };
  return out;
}

const isVariantArray = (v: unknown): v is VariantInput[] =>
  Array.isArray(v) && v.every((x) => validateVariant(x) !== null);

function pickVariantArray(v: unknown): VariantInput[] | null {
  if (!isVariantArray(v)) return null;
  return (v as unknown[]).map((x) => validateVariant(x)!);
}

function validateOverride(v: unknown): ModelOverride | null {
  if (!isRecord(v)) return null;
  const out: ModelOverride = {};
  if (isString(v["name"])) out.name = v["name"];
  if (isRecord(v["limit"])) {
    const limit: { context?: number; output?: number } = {};
    if (isPosInt(v["limit"]["context"])) limit.context = v["limit"]["context"];
    if (isPosInt(v["limit"]["output"])) limit.output = v["limit"]["output"];
    if (limit.context !== undefined || limit.output !== undefined) out.limit = limit;
  }
  if (isRecord(v["capabilities"])) {
    const capabilities: { tools?: boolean; input?: string[]; output?: string[] } = {};
    if (isBool(v["capabilities"]["tools"])) capabilities.tools = v["capabilities"]["tools"];
    if (isStrArray(v["capabilities"]["input"])) capabilities.input = [...v["capabilities"]["input"]];
    if (isStrArray(v["capabilities"]["output"])) capabilities.output = [...v["capabilities"]["output"]];
    if (Object.keys(capabilities).length > 0) out.capabilities = capabilities;
  }
  const variants = pickVariantArray(v["variants"]);
  if (variants) out.variants = variants;
  const extraVariants = pickVariantArray(v["extraVariants"]);
  if (extraVariants) out.extraVariants = extraVariants;
  if (isBool(v["disabled"])) out.disabled = v["disabled"];
  return out;
}

function mergeOverride(fileV: unknown, ctxV: unknown): ModelOverride | null {
  const f = isRecord(fileV) ? validateOverride(fileV) : null;
  const c = isRecord(ctxV) ? validateOverride(ctxV) : null;
  if (!f && !c) return null;
  const merged: ModelOverride = { ...(f ?? {}), ...(c ?? {}) };
  // per-field merge so a ctx entry can extend (not replace) a file entry
  if (f && c) {
    const lim = { ...f.limit, ...c.limit };
    merged.limit = lim.context !== undefined || lim.output !== undefined ? lim : undefined;
    const cap = { ...f.capabilities, ...c.capabilities };
    merged.capabilities =
      cap.tools !== undefined || cap.input !== undefined || cap.output !== undefined
        ? cap
        : undefined;
    merged.variants = c.variants ?? f.variants;
    merged.extraVariants = c.extraVariants ?? f.extraVariants;
    merged.name = c.name ?? f.name;
    merged.disabled = c.disabled ?? f.disabled;
  }
  return merged;
}

function resolveDefaults(
  fileV: unknown,
  ctxV: unknown,
): ModelDefaults {
  const f = isRecord(fileV) ? fileV : {};
  const c = isRecord(ctxV) ? ctxV : {};
  const leaf = <T>(cv: unknown, fv: unknown, valid: (v: unknown) => v is T, fallback: T): T => {
    if (valid(cv)) return cv;
    if (valid(fv)) return fv;
    return fallback;
  };
  const fl = isRecord(f["limit"]) ? f["limit"] : {};
  const cl = isRecord(c["limit"]) ? c["limit"] : {};
  const fc = isRecord(f["capabilities"]) ? f["capabilities"] : {};
  const cc = isRecord(c["capabilities"]) ? c["capabilities"] : {};
  return {
    limit: {
      context: leaf(cl["context"], fl["context"], isPosInt, BUILTIN_PROVIDER_OPTIONS.defaults.limit.context),
      output: leaf(cl["output"], fl["output"], isPosInt, BUILTIN_PROVIDER_OPTIONS.defaults.limit.output),
    },
    capabilities: {
      tools: leaf(cc["tools"], fc["tools"], isBool, BUILTIN_PROVIDER_OPTIONS.defaults.capabilities.tools),
      input: leaf(cc["input"], fc["input"], isStrArray, BUILTIN_PROVIDER_OPTIONS.defaults.capabilities.input),
      output: leaf(cc["output"], fc["output"], isStrArray, BUILTIN_PROVIDER_OPTIONS.defaults.capabilities.output),
    },
    variants:
      pickVariantArray(c["variants"]) ??
      pickVariantArray(f["variants"]) ??
      BUILTIN_PROVIDER_OPTIONS.defaults.variants,
  };
}

function resolveAliases(fileV: unknown, ctxV: unknown): Record<string, AliasSpec> {
  const f = isRecord(fileV) ? fileV : {};
  const c = isRecord(ctxV) ? ctxV : {};
  const out: Record<string, AliasSpec> = {};
  for (const key of new Set([...Object.keys(f), ...Object.keys(c)])) {
    const raw = key in c ? c[key] : f[key];
    if (isString(raw)) {
      out[key] = raw;
      continue;
    }
    if (isRecord(raw)) {
      if (!isString(raw["model"])) continue;
      const ovr = validateOverride(raw);
      out[key] = {
        ...(ovr ?? {}),
        model: raw["model"],
      };
    }
  }
  return out;
}

function resolveOverrides(fileV: unknown, ctxV: unknown): Record<string, ModelOverride> {
  const f = isRecord(fileV) ? fileV : {};
  const c = isRecord(ctxV) ? ctxV : {};
  const out: Record<string, ModelOverride> = {};
  for (const id of new Set([...Object.keys(f), ...Object.keys(c)])) {
    const merged = mergeOverride(f[id], c[id]);
    if (merged) out[id] = merged;
  }
  return out;
}

/** Headers merge per key: ctx ▸ file, non-string values dropped. */
function resolveHeaders(fileV: unknown, ctxV: unknown): Record<string, string> {
  const f = isRecord(fileV) ? fileV : {};
  const c = isRecord(ctxV) ? ctxV : {};
  const out: Record<string, string> = {};
  for (const key of new Set([...Object.keys(f), ...Object.keys(c)])) {
    const cv = c[key];
    const v = typeof cv === "string" ? cv : f[key];
    if (typeof v === "string") out[key] = v;
  }
  return out;
}

/**
 * Normalize one source (ctx.options or the parsed file) to a
 * provider → raw-options map: the map form as-is (a bare string value is
 * shorthand for `{ url }`), or the legacy form (a string `providerID`
 * key) as a single entry named by that key. Entries whose value is
 * neither a string nor an object are skipped.
 */
function toProviderEntries(
  raw: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, Record<string, unknown>> {
  const r = isRecord(raw) ? raw : {};
  if (typeof r["providerID"] === "string" && r["providerID"] !== "") {
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) if (k !== "providerID") rest[k] = v;
    return { [r["providerID"] as string]: rest };
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, v] of Object.entries(r)) {
    if (typeof v === "string" && v !== "") out[id] = { url: v };
    else if (isRecord(v)) out[id] = { ...v };
  }
  return out;
}

function resolveProvider(
  fileV: Record<string, unknown> | undefined,
  ctxV: Record<string, unknown> | undefined,
): ProviderOptions {
  const file = isRecord(fileV) ? fileV : {};
  const ctx = isRecord(ctxV) ? ctxV : {};
  const pick = <T>(key: string, valid: (v: unknown) => v is T, fallback: T): T => {
    const cv = ctx[key];
    if (cv !== undefined && valid(cv)) return cv;
    const fv = file[key];
    if (fv !== undefined && valid(fv)) return fv;
    return fallback;
  };

  const efforts = file["variantReasoningEfforts"];
  const ctxEfforts = ctx["variantReasoningEfforts"];
  let variantReasoningEfforts: string[] | null = null;
  if (ctxEfforts !== undefined && isStrArray(ctxEfforts)) variantReasoningEfforts = [...ctxEfforts];
  else if (ctxEfforts === null) variantReasoningEfforts = null;
  else if (efforts !== undefined && isStrArray(efforts)) variantReasoningEfforts = [...efforts];

  // Same shape as variantReasoningEfforts (null = feature off), with the
  // difference that an explicit file null is honored too: the sibling file
  // is the user's own, and "no exclusion" is a value, not an absence.
  let excludeModels: string | null = BUILTIN_PROVIDER_OPTIONS.excludeModels;
  const ctxExclusion = ctx["excludeModels"];
  if (ctxExclusion !== undefined && isExclusion(ctxExclusion)) excludeModels = ctxExclusion;
  else {
    const fileExclusion = file["excludeModels"];
    if (fileExclusion !== undefined && isExclusion(fileExclusion)) excludeModels = fileExclusion;
  }

  return {
    url: pick("url", isHttpUrl, BUILTIN_PROVIDER_OPTIONS.url),
    engine: pick("engine", isEngineOption, BUILTIN_PROVIDER_OPTIONS.engine),
    headers: resolveHeaders(file["headers"], ctx["headers"]),
    modelsPath: pick("modelsPath", isString, BUILTIN_PROVIDER_OPTIONS.modelsPath),
    propsPath: pick("propsPath", isString, BUILTIN_PROVIDER_OPTIONS.propsPath),
    includeUnloaded: pick("includeUnloaded", isBool, BUILTIN_PROVIDER_OPTIONS.includeUnloaded),
    disableUnloaded: pick("disableUnloaded", isBool, BUILTIN_PROVIDER_OPTIONS.disableUnloaded),
    excludeModels,
    refreshMs: pick("refreshMs", isPosInt, BUILTIN_PROVIDER_OPTIONS.refreshMs),
    sse: pick("sse", isBool, BUILTIN_PROVIDER_OPTIONS.sse),
    timeoutMs: pick("timeoutMs", isPosInt, BUILTIN_PROVIDER_OPTIONS.timeoutMs),
    autoVariants: pick("autoVariants", isBool, BUILTIN_PROVIDER_OPTIONS.autoVariants),
    variantReasoningEfforts,
    noThinkVariant: pick("noThinkVariant", isBool, BUILTIN_PROVIDER_OPTIONS.noThinkVariant),
    defaults: resolveDefaults(file["defaults"], ctx["defaults"]),
    overrides: resolveOverrides(file["overrides"], ctx["overrides"]),
    aliases: resolveAliases(file["aliases"], ctx["aliases"]),
    propsForUnloaded: pick("propsForUnloaded", isPropForUnloaded, BUILTIN_PROVIDER_OPTIONS.propsForUnloaded),
    propsCache: pick("propsCache", isBool, BUILTIN_PROVIDER_OPTIONS.propsCache),
  };
}

/**
 * Resolve the options for every provider in either source.
 *
 * @param ctxOptions options object from the object-form `plugins` entry —
 *   a provider id → options map (or a bare string per provider), or the
 *   legacy flat form — or null/undefined for a bare entry
 * @param fileText raw text of the `options.jsonc` sibling of src/index.ts,
 *   or null when the file is absent. Throws on malformed JSONC.
 * @returns provider id → resolved options; empty when no provider is
 *   configured anywhere.
 */
export function resolveOptions(
  ctxOptions: Readonly<Record<string, unknown>> | null | undefined,
  fileText: string | null | undefined,
): Record<string, ProviderOptions> {
  let file: Record<string, unknown> = {};
  if (fileText != null && fileText.trim() !== "") {
    const parsed: unknown = JSON.parse(stripJsonc(fileText));
    if (!isRecord(parsed)) throw new Error("options file must contain a JSON object");
    file = parsed;
  }
  const ctxEntries = toProviderEntries(ctxOptions);
  const fileEntries = toProviderEntries(file);
  const out: Record<string, ProviderOptions> = {};
  for (const id of new Set([...Object.keys(ctxEntries), ...Object.keys(fileEntries)])) {
    out[id] = resolveProvider(fileEntries[id], ctxEntries[id]);
  }
  return out;
}
