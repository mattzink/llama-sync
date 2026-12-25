/**
 * Per-model properties: fetch + whitelist parse of GET /props.
 *
 * The `chat_template` field is the model's raw jinja prompt and an
 * LLM-context hazard: this module reads it in place for one bounded
 * signal (the `enable_thinking` presence check) and discards it. No
 * template text — and no `media_marker` — ever survives parseProps, so
 * none of it can reach storage, the inventory, logs, or error messages.
 *
 * The reasoning-effort variant levels come from the service itself:
 * llama.cpp exposes `chat_template_caps.reasoning_effort_levels` on current
 * builds (the levels the template renders distinctly, lowest to highest).
 * Older builds and engines that report tiers on the model list instead
 * (Basalt via the model list's `reasoning.supported_efforts`) parse to an
 * empty set here — no effort variants from props, everything else
 * unaffected.
 *
 * Also holds the pure props-cache merge/evict/validate helpers; the
 * ctx.storage plumbing lives in index.ts.
 */

import { stableStringify } from "./hash.js";
import { errorBodyMessage, fetchHttp, isRecord } from "./discover.js";

const CAP_KEYS = [
  "supports_tools",
  "supports_tool_calls",
  "supports_parallel_tool_calls",
  "supports_object_arguments",
  "supports_reasoning_effort",
  "supports_preserve_reasoning",
  "supports_system_role",
  "supports_string_content",
  "supports_typed_content",
] as const;

export type ChatTemplateCap = (typeof CAP_KEYS)[number];

export interface ChatTemplateCaps {
  supports_tools: boolean;
  supports_tool_calls: boolean;
  supports_parallel_tool_calls: boolean;
  supports_object_arguments: boolean;
  supports_reasoning_effort: boolean;
  supports_preserve_reasoning: boolean;
  supports_system_role: boolean;
  supports_string_content: boolean;
  supports_typed_content: boolean;
}

export interface ModelProps {
  /** default_generation_settings.n_ctx — authoritative context limit. */
  n_ctx: number | null;
  caps: ChatTemplateCaps;
  modalities: { vision: boolean; video: boolean; audio: boolean };
  is_sleeping: boolean;
  /** Bounded substring check: the template mentions `enable_thinking` (drives the no-think variant). */
  hasEnableThinking: boolean;
  /**
   * The reasoning-effort levels the service's template renders
   * distinctly, in canonical order — straight from
   * `chat_template_caps.reasoning_effort_levels` (current builds).
   * Empty when the field is absent (older builds) or the capability is
   * off: no auto-derived effort variants, everything else unaffected.
   */
  effortLevels: string[];
}

export interface PropsCacheEntry {
  at: number;
  props: ModelProps;
  /**
   * The `--ctx-size` parsed from the entry's `status.args` when the props
   * were fetched (null when absent). Recorded so the cache can tell a
   * preset repoint (the arg changed) from a runtime value that merely
   * differs from the arg.
   */
  ctxSize: number | null;
}

export type PropsCache = Record<string, PropsCacheEntry>;

function parseCaps(v: unknown): ChatTemplateCaps {
  const src = isRecord(v) ? v : {};
  const caps = {} as ChatTemplateCaps;
  for (const k of CAP_KEYS) caps[k] = src[k] === true;
  // Tool support is reported under either legacy flag depending on the
  // engine/version: either one being true means tools are supported.
  if (caps.supports_tool_calls) caps.supports_tools = true;
  return caps;
}

/**
 * Whitelist of `chat_template_caps.reasoning_effort_levels` (current
 * builds): the levels the template renders distinctly, in the server's
 * canonical order (lowest to highest, alias classes already collapsed to
 * their highest member). The order is authoritative — the variants it
 * drives must come out in the same order. Non-arrays and non-string
 * entries degrade to nothing; duplicates are dropped.
 */
function parseEffortLevels(capsJson: unknown): string[] {
  const src = isRecord(capsJson) ? capsJson : {};
  const raw = src["reasoning_effort_levels"];
  if (!Array.isArray(raw)) return [];
  const levels: string[] = [];
  for (const v of raw) {
    if (typeof v === "string" && v !== "" && !levels.includes(v)) levels.push(v);
  }
  return levels;
}

/**
 * Whitelist projection of a /props response. Returns null when the body is
 * not a usable object; missing sub-objects degrade to safe defaults
 * (caps false, modalities false, n_ctx null, no effort levels).
 */
export function parseProps(json: unknown): ModelProps | null {
  if (!isRecord(json)) return null;
  const dgs = isRecord(json["default_generation_settings"]) ? json["default_generation_settings"] : null;
  const n_ctx =
    dgs && typeof dgs["n_ctx"] === "number" && Number.isFinite(dgs["n_ctx"]) && dgs["n_ctx"] > 0
      ? dgs["n_ctx"]
      : null;
  const mod = isRecord(json["modalities"]) ? json["modalities"] : {};
  const template = typeof json["chat_template"] === "string" ? json["chat_template"] : null;
  const capsJson = json["chat_template_caps"];
  const caps = parseCaps(capsJson);
  return {
    n_ctx,
    caps,
    modalities: {
      vision: mod["vision"] === true,
      video: mod["video"] === true,
      audio: mod["audio"] === true,
    },
    is_sleeping: json["is_sleeping"] === true,
    hasEnableThinking: template !== null && template.includes("enable_thinking"),
    effortLevels: caps.supports_reasoning_effort ? parseEffortLevels(capsJson) : [],
  };
}

export interface PropsFetchResult {
  props: ModelProps | null;
  /** Bounded failure text (HTTP status + server error.message only). */
  error: string | null;
}

export async function fetchProps(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<PropsFetchResult> {
  const out = await fetchHttp(url, headers, timeoutMs, undefined, fetchImpl);
  if (out.status >= 200 && out.status < 300) {
    const props = parseProps(out.json);
    if (props) return { props, error: null };
    return { props: null, error: "unparseable props response" };
  }
  if (out.status === 0) return { props: null, error: "network error or timeout" };
  return { props: null, error: `HTTP ${out.status}: ${errorBodyMessage(out.json)}` };
}

// ---------------------------------------------------------------------------
// Pure props-cache helpers
// ---------------------------------------------------------------------------

/** Content equality of two projections (the cache `at` timestamp is excluded). */
export function propsEqual(a: ModelProps, b: ModelProps): boolean {
  return stableStringify(a) === stableStringify(b);
}

/**
 * Evict entries whose id is absent from this poll's /models list, and drop
 * entries whose recorded `--ctx-size` (the arg at fetch time) no longer
 * equals the current one — a repointed preset. The comparison is arg-vs-arg
 * on purpose: the runtime `n_ctx` legitimately differs from the arg without
 * any repoint (the server pads the context up to a multiple of 256, and
 * `--parallel > 1` splits it per slot), so comparing `n_ctx` to the arg
 * would evict healthy entries every poll. The guard is inert when the arg
 * is absent on both sides (plain servers: a model swap changes the id and
 * eviction handles it).
 *
 * `ctxSizes` maps every live id to its parsed `--ctx-size` (null when absent).
 */
export function evictAndValidate(
  cache: PropsCache,
  ctxSizes: ReadonlyMap<string, number | null>,
): { cache: PropsCache; dirty: boolean } {
  let dirty = false;
  const next: PropsCache = {};
  for (const [id, entry] of Object.entries(cache)) {
    if (!ctxSizes.has(id)) {
      dirty = true;
      continue;
    }
    if ((entry.ctxSize ?? null) !== (ctxSizes.get(id) ?? null)) {
      dirty = true;
      continue;
    }
    next[id] = entry;
  }
  return { cache: next, dirty };
}
