/**
 * Mapping: (endpoint entry, props projection, options) → Model.Info.
 *
 * Full-coverage mapping: every Model.Info property is either derived or
 * explicitly left to Model.Info.default(). settings/headers/body/package/
 * family are intentionally not set: the service exposes no per-model source
 * for them (settings would be the server-wide sampling defaults, body would
 * clash with per-variant chat_template_kwargs, and there is no per-model
 * auth or package/family identity). Mapping is source-agnostic: it cannot
 * tell fresh props from validated cached props (deliberate — option
 * changes re-apply to cached values on the next poll).
 *
 * Also holds the inventory exclusion filter (filterExcluded): the caller
 * applies it to the fetched list before any props work, so an excluded id
 * is treated as absent for the whole refresh — no props call, no
 * props-cache entry (stale ones evict), aliases targeting it skipped.
 */

import { Model, Provider } from "@opencode/plugin";
import { ctxSizeFromArgs, type EngineKind, type ModelEntry } from "./discover.js";
import { getEngine } from "./engines/index.js";
import type { VariantSource } from "./engines/types.js";
import type { ModelProps, PropsCache } from "./props.js";
import type { ModelOverride, Options, VariantInput } from "./options.js";

const KNOWN_MEDIA: Record<string, boolean> = { text: true, image: true, video: true, audio: true };

/**
 * This poll's props for an entry: the fresh projection wins over a
 * validated cached entry; null when neither exists. Mapping is
 * deliberately source-agnostic (fresh vs cached is indistinguishable).
 */
export function selectProps(
  id: string,
  fresh: ReadonlyMap<string, ModelProps>,
  cache: PropsCache,
): ModelProps | null {
  return fresh.get(id) ?? cache[id]?.props ?? null;
}

export interface DeriveContext {
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

/**
 * Word joiner used to keep an underscore-joined quant tag whole across
 * the word split; restored to `_` when the tag is displayed.
 */
const QUANT_JOIN = "\u0000";

/**
 * A quant tag with underscore suffixes (q4_k_m, iq3_xs, mxfp4_moe) at a
 * word boundary — start of id or a non-alphanumeric such as `-`, `_`,
 * `.`, or whitespace. Its underscores are joiners inside the tag, not
 * word breaks, so they are protected from the split in prettify.
 */
const QUANT_TAG_RE = /(^|[^a-z0-9])(?:(?:i|t|a)q|(?:mx|b|ud)?[qi]|(?:mx|b|ud)?fp?)\d{1,2}(?:_[a-z0-9]{1,3})+/gi;

/** A whole word that is a quant or precision tag: q4, q4m, q5xl, f16, fp8, bf16, iq3_xs, tq1_0. */
const QUANT_TOKEN_RE = /^(?:(?:i|t|a)q|(?:mx|b|ud)?[qi]|(?:mx|b|ud)?fp?)\d{1,2}(?:[a-z]{1,2}|(?:_[a-z0-9]{1,3})+)?$/i;

/** A parameter count: 27b, 405b, 1.5b, 1m; an a prefix marks active MoE parameters (a3b). */
const PARAM_COUNT_RE = /^[aA]?\d+(\.\d+)?[mMbBtT]$/;

/**
 * Canonical stylization for the generic component words in model ids
 * whose display form differs from plain title case — so a word that
 * title-cases to its canonical form (base, chat, instruct) needs no
 * entry. The table covers format/precision abbreviations and the
 * speculative-decoding method names. Keys are lowercase, values the
 * display form; a word followed by a digit run keeps the run
 * (dflash2 → DFlash2, eagle3 → EAGLE3). Model-family and organization
 * names are deliberately not in this table — owner-defined and
 * open-ended — and fall to title case.
 */
const WORD_STYLES: Record<string, string> = {
  awq: "AWQ", // activation-aware weight quantization
  cpt: "CPT", // continued pre-training
  dflash: "DFlash", // block-diffusion draft model (speculative decoding)
  dpo: "DPO", // direct preference optimization
  dspark: "DSpark", // DFlash draft + Markov/confidence heads
  eagle: "EAGLE", // hidden-state autoregressive draft model
  gguf: "GGUF", // llama.cpp's GGUF container format
  gptq: "GPTQ", // post-training weight quantization
  int: "INT", // integer weight precision (int4/int8)
  it: "IT", // instruction-tuned
  lilicorr: "LiLiCorr", // DFlash draft + candidate scorer
  lora: "LoRA", // low-rank adapter
  mlx: "MLX", // Apple's MLX container format
  moe: "MoE", // mixture of experts
  mtp: "MTP", // multi-token prediction head
  nf: "NF", // NormalFloat precision (nf4)
  nvfp: "NVFP", // NVIDIA FP4 precision (nvfp4)
  rlhf: "RLHF", // reinforcement learning from human feedback
  sft: "SFT", // supervised fine-tuning
  vl: "VL", // vision-language
};

function styleToken(token: string): string {
  // A protected quant tag: restore the underscores, render all-caps.
  if (token.includes(QUANT_JOIN)) {
    return token.replaceAll(QUANT_JOIN, "_").toUpperCase();
  }
  // Parameter counts: uppercase the unit letter (and the a prefix).
  if (PARAM_COUNT_RE.test(token)) {
    return token.charAt(0).toUpperCase() + token.slice(1, -1) + token.charAt(token.length - 1).toUpperCase();
  }
  // Quant/precision tags render in their canonical all-caps form.
  if (QUANT_TOKEN_RE.test(token)) {
    return token.toUpperCase();
  }
  // Known component words take their canonical stylization.
  const lower = token.toLowerCase();
  const styled = WORD_STYLES[lower];
  if (styled !== undefined) return styled;
  const worded = /^([a-z]+)(\d+)$/.exec(lower);
  if (worded !== null) {
    const wordStyle = WORD_STYLES[worded[1]!];
    if (wordStyle !== undefined) return wordStyle + worded[2]!;
  }
  // Fallback: title case.
  return token.charAt(0).toUpperCase() + token.slice(1);
}

/**
 * The endpoint exposes no display name: prettify the id. Words are the
 * runs between `-`, `_`, and whitespace; dots are kept — in model ids
 * they mark version decimals ("3.8", "1.5b", "v0.2"), never word
 * breaks. Within a word: parameter counts get an uppercase unit letter
 * (27b → 27B, 1.5b → 1.5B, a3b → A3B); quant/precision tags render
 * whole and all-caps (q4_k_m → Q4_K_M, q5xl → Q5XL); words whose
 * canonical form is not plain title case take their canonical
 * stylization (dflash2 → DFlash2, dspark → DSpark, eagle3 → EAGLE3,
 * gguf → GGUF, it → IT); everything else title-cases.
 */
export function prettify(id: string): string {
  return id
    .replace(QUANT_TAG_RE, (whole, boundary: string) => boundary + whole.slice(boundary.length).replaceAll("_", QUANT_JOIN))
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(styleToken)
    .join(" ");
}

function knownTypes(modalities: readonly string[]): string[] {
  return [...new Set(modalities.filter((t) => t in KNOWN_MEDIA))];
}

/**
 * Auto-derived variants from a normalized engine source: one effort variant
 * per level in `effortLevels` (canonical lowest-to-highest order, excluding
 * the off tier), optionally restricted by `variantReasoningEfforts`, plus
 * the `no-think` variant when the engine source reports a thinking-off
 * mode. Every emitted setting is a plain constant — never taken from the
 * template.
 */
export function deriveVariants(source: VariantSource, options: Options): VariantInput[] {
  const out: VariantInput[] = [];
  const restriction = options.variantReasoningEfforts;
  const levels = restriction
    ? source.effortLevels.filter((level) => restriction.includes(level))
    : source.effortLevels;
  for (const level of levels) {
    out.push({
      id: level,
      settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: level } },
    });
  }
  if (options.noThinkVariant && source.supportsOff) {
    out.push({ id: "no-think", settings: { chat_template_kwargs: { enable_thinking: false } } });
  }
  return out;
}

/**
 * Merge additive variants: a same-`id` extra replaces the base entry
 * (OpenCode's catalog semantics for same-id variants), others append.
 */
export function mergeExtras(base: readonly VariantInput[], extras: readonly VariantInput[] | undefined): VariantInput[] {
  if (!extras || extras.length === 0) return [...base];
  const out = [...base];
  for (const ex of extras) {
    const i = out.findIndex((v) => v.id === ex.id);
    if (i !== -1) out[i] = { ...ex };
    else out.push({ ...ex });
  }
  return out;
}

export interface DerivedModelInput {
  providerID: string;
  catalogId: string;
  modelID: string;
  name: string;
  variants: readonly VariantInput[];
  releasedMs: number;
  context: number;
  output: number;
  tools: boolean;
  input: readonly string[];
  outputModalities: readonly string[];
  enabled: boolean;
}

/** Build a Model.Info: Model.Info.default() spread, then the table's values. */
export function buildModel(a: DerivedModelInput): Model.Info {
  const providerID = Provider.ID.make(a.providerID);
  const base = Model.Info.default(providerID, Model.ID.make(a.catalogId));
  return {
    ...base,
    id: Model.ID.make(a.catalogId),
    modelID: Model.ID.make(a.modelID),
    providerID,
    name: a.name,
    variants: a.variants.map((v) => ({
      id: Model.VariantID.make(v.id),
      ...(v.settings !== undefined ? { settings: { ...v.settings } } : {}),
      ...(v.headers !== undefined ? { headers: { ...v.headers } } : {}),
      ...(v.body !== undefined ? { body: { ...v.body } } : {}),
    })),
    time: { released: Number.isFinite(a.releasedMs) ? a.releasedMs : 0 },
    cost: [],
    status: "active",
    enabled: a.enabled,
    limit: { context: a.context, output: a.output },
    capabilities: {
      tools: a.tools,
      input: [...a.input],
      output: [...a.outputModalities],
    },
  };
}

export interface AliasInfo {
  catalogId: string;
  /** Effective enabled of the target entry (alias inherits unless overridden). */
  inheritedEnabled: boolean;
}

/**
 * Map one endpoint entry (or an alias re-emission of the target entry).
 * Returns null when the entry is hidden (unloaded + includeUnloaded: false).
 * Pure derivation — it never logs; warnings belong to the caller
 * (buildInventory, which owns the alias-level diagnostics).
 */
export function deriveModel(
  e: ModelEntry,
  p: ModelProps | null,
  options: Options,
  override: ModelOverride | undefined,
  alias?: AliasInfo,
  engine: EngineKind = "llamacpp",
): Model.Info | null {
  const d = options.defaults;
  const profile = getEngine(engine);
  if (!alias && profile.isUnloaded(e) && !options.includeUnloaded) return null;

  // limit.context: override ▸ props n_ctx ▸ --ctx-size (router-only) ▸
  // meta.n_ctx ▸ defaults. Props win outright: the runtime value
  // legitimately differs from the arg (the server pads the context up to
  // a multiple of 256, --parallel > 1 splits it per slot), the precedence
  // is deterministic, and nothing about the difference is actionable —
  // no warning is logged for it.
  let context: number;
  const argsCtx = e.status ? ctxSizeFromArgs(e.status.args) : null;
  if (override?.limit?.context !== undefined) {
    context = override.limit.context;
  } else if (p !== null && p.n_ctx !== null) {
    context = p.n_ctx;
  } else if (argsCtx !== null) {
    context = argsCtx;
  } else if (e.meta?.n_ctx !== undefined) {
    context = e.meta.n_ctx;
  } else {
    context = d.limit.context;
  }
  const output = override?.limit?.output ?? d.limit.output;

  // capabilities
  const tools =
    override?.capabilities?.tools ??
    (p ? p.caps.supports_tools || p.caps.supports_tool_calls : d.capabilities.tools);
  let input: string[] | null = null;
  if (override?.capabilities?.input) {
    input = [...override.capabilities.input];
  } else if (p) {
    // props modalities first: always text; vision→image, video→video, audio→audio
    input = [
      "text",
      ...(p.modalities.vision ? ["image"] : []),
      ...(p.modalities.video ? ["video"] : []),
      ...(p.modalities.audio ? ["audio"] : []),
    ];
  } else if (e.architecture && e.architecture.input_modalities.length > 0) {
    const v = knownTypes(e.architecture.input_modalities);
    if (v.length > 0) input = v;
  }
  if (input === null) input = [...d.capabilities.input];

  // llama.cpp models are text-output in practice; the router's
  // output_modalities is the only source (router-only field).
  let outputModalities: string[] | null = null;
  if (override?.capabilities?.output) {
    outputModalities = [...override.capabilities.output];
  } else if (e.architecture && e.architecture.output_modalities.length > 0) {
    const v = knownTypes(e.architecture.output_modalities);
    if (v.length > 0) outputModalities = v;
  }
  if (outputModalities === null) outputModalities = [...d.capabilities.output];

  // variants: explicit ▸ auto-derived (autoVariants && engine source) ▸
  // defaults; extraVariants merged in either way.
  const variantSource = profile.variantSource(e, p);
  const baseVariants: VariantInput[] =
    override?.variants ??
    (options.autoVariants && variantSource
      ? deriveVariants(variantSource, options)
      : [...d.variants]);
  const variants = mergeExtras(baseVariants, override?.extraVariants);

  // enabled: override wins when explicit (both true and false);
  // unloaded policy applies to engine-defined unloaded-like states only
  // (transient states stay selectable); aliases inherit the target's
  // effective enabled.
  let enabled: boolean;
  if (override?.disabled === true) {
    enabled = false;
  } else if (override?.disabled === false) {
    enabled = true;
  } else if (alias) {
    enabled = alias.inheritedEnabled;
  } else {
    enabled = !(profile.isUnloaded(e) && options.disableUnloaded);
  }

  return buildModel({
    providerID: options.providerID,
    catalogId: alias?.catalogId ?? e.id,
    modelID: e.id,
    name: override?.name ?? prettify(alias?.catalogId ?? e.id),
    variants,
    releasedMs: e.created * 1000,
    context,
    output,
    tools,
    input,
    outputModalities,
    enabled,
  });
}

/**
 * Drop entries whose id matches the exclusion pattern (a JS regex source,
 * matched with .test semantics — no anchors are added, so a `^` is what
 * pins a prefix). A null pattern keeps every entry.
 */
export function filterExcluded(entries: readonly ModelEntry[], pattern: string | null): ModelEntry[] {
  if (pattern === null) return [...entries];
  const re = new RegExp(pattern);
  return entries.filter((e) => !re.test(e.id));
}

/**
 * Build the full inventory: discovered entries in list order, then aliases.
 * Aliases are additional catalog entries for the same model —
 * discovered ids are never renamed. An alias is skipped when its target is
 * absent this poll (one warn); an alias key colliding with a discovered id
 * is rejected (one error).
 */
export function buildInventory(
  entries: readonly ModelEntry[],
  props: ReadonlyMap<string, ModelProps>,
  options: Options,
  ctx: DeriveContext,
  engine: EngineKind = "llamacpp",
): Model.Info[] {
  const models: Model.Info[] = [];
  const mapped = new Map<string, { entry: ModelEntry; info: Model.Info }>();
  for (const e of entries) {
    const info = deriveModel(e, props.get(e.id) ?? null, options, options.overrides[e.id], undefined, engine);
    if (info) {
      models.push(info);
      mapped.set(e.id, { entry: e, info });
    }
  }
  for (const [aliasKey, spec] of Object.entries(options.aliases)) {
    const targetId = typeof spec === "string" ? spec : spec.model;
    if (entries.some((e) => e.id === aliasKey)) {
      ctx.error(`alias "${aliasKey}": collides with a discovered model id; rejected`);
      continue;
    }
    const target = mapped.get(targetId);
    if (!target) {
      ctx.warn(`alias "${aliasKey}": target "${targetId}" not in the current model list; skipping`);
      continue;
    }
    const ovr = typeof spec === "string" ? undefined : spec;
    const info = deriveModel(
      target.entry,
      props.get(targetId) ?? null,
      options,
      ovr,
      { catalogId: aliasKey, inheritedEnabled: target.info.enabled },
      engine,
    );
    if (info) models.push(info);
  }
  return models;
}
