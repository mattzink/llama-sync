import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildInventory,
  deriveModel,
  deriveVariants,
  filterExcluded,
  mergeExtras,
  prettify,
  selectProps,
  type DeriveContext,
} from "../map.js";
import { parseModelsList, type ModelEntry } from "../discover.js";
import { getEngine } from "../engines/index.js";
import { BUILTIN_PROVIDER_OPTIONS, type Options } from "../options.js";
import { parseProps, type ModelProps } from "../props.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

const routerEntries = (): ModelEntry[] => parseModelsList(fixture("router-models.json"))!;
const plainEntry = (): ModelEntry => parseModelsList(fixture("plain-models.json"))![0]!;
const basaltEntries = (): ModelEntry[] => parseModelsList(fixture("basalt-models.json"))!;
const basaltEntry = (id: string): ModelEntry => basaltEntries().find((e) => e.id === id)!;

function dctx(): DeriveContext & { warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  return { warn: (m) => warnings.push(m), error: (m) => errors.push(m), warnings, errors };
}

function opts(over: Partial<Options> = {}): Options {
  return { providerID: "gpuz", ...BUILTIN_PROVIDER_OPTIONS, ...over };
}

/** Qwen props, current build: the service reports its effort levels. */
const qwenProps = (): ModelProps => parseProps(fixture("router-props-loaded.json"))!;

/** Qwen props, older build: same template, no levels field → no effort variants. */
const qwenLegacyProps = (): ModelProps => parseProps(fixture("router-props-loaded-legacy.json"))!;

/** Plain (text-only) props with no effort support. */
const plainProps = (): ModelProps => parseProps(fixture("plain-props.json"))!;

/** Basalt props with the reduced caps object and no effort-levels field. */
const basaltProps = (): ModelProps => parseProps(fixture("basalt-props-loaded.json"))!;

/** Normalized variant source for a llama.cpp props projection. */
const llamaSource = (p: ModelProps) => getEngine("llamacpp").variantSource(loadedEntry(), p)!;

function entry(id: string, over: Partial<ModelEntry> = {}): ModelEntry {
  return { id, aliases: [], tags: [], created: 1790803842, ...over };
}

const loadedEntry = (ctxSize = "160000"): ModelEntry =>
  entry("m", { status: { value: "loaded", args: ["--alias", "m", "--ctx-size", ctxSize] }, meta: { n_ctx: 160000 } });

const unloadedEntry = (over: Partial<ModelEntry> = {}): ModelEntry =>
  entry("m", { status: { value: "unloaded", args: [] }, ...over });

describe("full inventory: all 4 live entries map to valid Model.Info", () => {
  const o = opts();
  const props = new Map([["qwen3.8-27b-q5xl-dflash2", qwenProps()]]);
  const ctx = dctx();
  const models = buildInventory(routerEntries(), props, o, ctx);

  it("emits one Model.Info per entry, with every required field", () => {
    expect(ctx.errors).toEqual([]);
    expect(models).toHaveLength(4);
    for (const m of models) {
      expect(typeof m.id).toBe("string");
      expect(m.id.length).toBeGreaterThan(0);
      expect(m.modelID).toBe(m.id); // no aliases in this config
      expect(m.providerID).toBe("gpuz");
      expect(typeof m.name).toBe("string");
      expect(m.name.length).toBeGreaterThan(0);
      expect(Array.isArray(m.variants)).toBe(true);
      expect(typeof m.time.released).toBe("number");
      expect(m.cost).toEqual([]);
      expect(m.status).toBe("active");
      expect(typeof m.enabled).toBe("boolean");
      expect(m.limit.context).toBeGreaterThan(0);
      expect(m.limit.output).toBeGreaterThan(0);
      expect(typeof m.capabilities.tools).toBe("boolean");
      expect(Array.isArray(m.capabilities.input)).toBe(true);
      expect(Array.isArray(m.capabilities.output)).toBe(true);
    }
  });

  it("loaded Qwen gets props-derived values; unloaded ones fall back to /models + defaults", () => {
    const loaded = models.find((m) => m.id === "qwen3.8-27b-q5xl-dflash2")!;
    expect(loaded.limit.context).toBe(160000); // props n_ctx
    expect(loaded.capabilities.input).toEqual(["text", "image", "video"]); // props modalities (finer than /models)
    expect(loaded.capabilities.tools).toBe(true);
    expect(loaded.variants.map((v) => v.id)).toEqual(["low", "medium", "xhigh", "no-think"]);
    expect(loaded.enabled).toBe(true);

    const q4xl = models.find((m) => m.id === "qwen3.8-27b-q4xl-dflash2")!;
    expect(q4xl.capabilities.input).toEqual(["text"]); // /models architecture, text-only
    expect(q4xl.limit.context).toBe(160000); // --ctx-size from args
    expect(q4xl.variants).toEqual([]); // never loaded → no props → defaults
    expect(q4xl.enabled).toBe(true); // includeUnloaded default
  });

  it("unloaded entries are included and enabled by default (includeUnloaded)", () => {
    for (const m of models) expect(m.enabled).toBe(true);
  });
});

describe("limit.context precedence (override ▸ props ▸ --ctx-size ▸ meta ▸ default)", () => {
  it("override wins over everything", () => {
    const o = opts({ overrides: { m: { limit: { context: 777 } } } });
    const info = deriveModel(loadedEntry(), qwenProps(), o, o.overrides["m"]);
    expect(info!.limit.context).toBe(777);
  });

  it("props n_ctx wins over --ctx-size (match or not)", () => {
    const info = deriveModel(loadedEntry(), qwenProps(), opts(), undefined);
    expect(info!.limit.context).toBe(160000);
  });

  it("props-vs-args mismatch → props win (benign and deterministic, no warning path exists)", () => {
    const info = deriveModel(loadedEntry("8192"), qwenProps(), opts(), undefined);
    expect(info!.limit.context).toBe(160000);
  });

  it("--ctx-size is used when props are absent", () => {
    const info = deriveModel(loadedEntry("8192"), null, opts(), undefined);
    expect(info!.limit.context).toBe(8192);
  });

  it("meta.n_ctx is used when props and args are absent (plain-server link)", () => {
    const info = deriveModel(entry("m", { meta: { n_ctx: 4096 } }), null, opts(), undefined);
    expect(info!.limit.context).toBe(4096);
  });

  it("defaults when nothing is available", () => {
    const info = deriveModel(entry("m"), null, opts(), undefined);
    expect(info!.limit.context).toBe(BUILTIN_PROVIDER_OPTIONS.defaults.limit.context);
  });

  it("malformed --ctx-size is skipped (falls through to meta)", () => {
    const info = deriveModel(
      entry("m", { status: { value: "loaded", args: ["--ctx-size", "abc"] }, meta: { n_ctx: 4096 } }),
      null,
      opts(),
      undefined,
    );
    expect(info!.limit.context).toBe(4096);
  });

  it("limit.output: override ▸ default (props max_tokens is −1/unlimited, unused)", () => {
    expect(deriveModel(loadedEntry(), qwenProps(), opts(), undefined)!.limit.output).toBe(32768);
    const o = opts({ overrides: { m: { limit: { output: 1234 } } } });
    expect(deriveModel(loadedEntry(), qwenProps(), o, o.overrides["m"])!.limit.output).toBe(1234);
  });
});

describe("capability mapping", () => {
  it("props modalities → input (text + vision→image + video→video + audio→audio)", () => {
    const p = { ...qwenProps(), modalities: { vision: true, video: true, audio: true } };
    expect(deriveModel(loadedEntry(), p, opts(), undefined)!.capabilities.input).toEqual([
      "text", "image", "video", "audio",
    ]);
  });

  it("fallback to /models architecture (validated subset) when props are null", () => {
    const q4xl = routerEntries().find((e) => e.id === "qwen3.8-27b-q4xl-dflash2")!;
    expect(deriveModel(q4xl, null, opts(), undefined)!.capabilities.input).toEqual(["text"]);
    const q5xl = routerEntries().find((e) => e.id === "qwen3.8-27b-q5xl")!;
    expect(deriveModel(q5xl, null, opts(), undefined)!.capabilities.input).toEqual(["text", "image"]);
  });

  it("unknown modality types are filtered", () => {
    const e = entry("m", { architecture: { input_modalities: ["text", "hologram"], output_modalities: ["text"] } });
    expect(deriveModel(e, null, opts(), undefined)!.capabilities.input).toEqual(["text"]);
  });

  it("output modalities: architecture (router-only) ▸ default; override wins", () => {
    expect(deriveModel(loadedEntry(), null, opts(), undefined)!.capabilities.output).toEqual(["text"]);
    const e = entry("m", { status: { value: "loaded", args: [] }, architecture: { input_modalities: ["text"], output_modalities: ["text", "image"] } });
    expect(deriveModel(e, null, opts(), undefined)!.capabilities.output).toEqual(["text", "image"]);
    const o = opts({ overrides: { m: { capabilities: { output: ["text"] } } } });
    expect(deriveModel(e, null, o, o.overrides["m"])!.capabilities.output).toEqual(["text"]);
    // plain entry (no architecture) → default
    expect(deriveModel(plainEntry(), null, opts(), undefined)!.capabilities.output).toEqual(["text"]);
  });

  it("tools: override ▸ props caps ▸ default (either tool flag satisfies)", () => {
    expect(deriveModel(loadedEntry(), qwenProps(), opts(), undefined)!.capabilities.tools).toBe(true);
    const callsTrue = { ...qwenProps(), caps: { ...qwenProps().caps, supports_tools: false } };
    expect(deriveModel(loadedEntry(), callsTrue, opts(), undefined)!.capabilities.tools).toBe(true);
    const bothFalse = {
      ...qwenProps(),
      caps: { ...qwenProps().caps, supports_tools: false, supports_tool_calls: false },
    };
    expect(deriveModel(loadedEntry(), bothFalse, opts(), undefined)!.capabilities.tools).toBe(false);
    const o = opts({ overrides: { m: { capabilities: { tools: false } } } });
    expect(deriveModel(loadedEntry(), qwenProps(), o, o.overrides["m"])!.capabilities.tools).toBe(false);
  });

  it("name: override ▸ prettified id", () => {
    expect(deriveModel(loadedEntry(), qwenProps(), opts(), undefined)!.name).toBe("M");
    const o = opts({ overrides: { m: { name: "My Model" } } });
    expect(deriveModel(loadedEntry(), qwenProps(), o, o.overrides["m"])!.name).toBe("My Model");
  });

  it("time.released = created * 1000 (ms); 0 when created is 0", () => {
    expect(deriveModel(loadedEntry(), qwenProps(), opts(), undefined)!.time.released).toBe(1790803842000);
    expect(deriveModel(entry("m", { created: 0 }), null, opts(), undefined)!.time.released).toBe(0);
  });
});

describe("plain-server entry (no status/architecture, has meta)", () => {
  it("with props → props-derived capabilities, enabled, created-based released", () => {
    const info = deriveModel(plainEntry(), plainProps(), opts(), undefined)!;
    expect(info.enabled).toBe(true);
    expect(info.limit.context).toBe(4096); // props n_ctx
    expect(info.capabilities.input).toEqual(["text"]); // all modalities false
    expect(info.capabilities.tools).toBe(false); // caps
    expect(info.time.released).toBe(1790803842000);
    expect(info.variants).toEqual([]); // no effort support, no enable_thinking
  });

  it("with props null → defaults (no architecture link to fall back on)", () => {
    const info = deriveModel(plainEntry(), null, opts(), undefined)!;
    expect(info.limit.context).toBe(4096); // meta.n_ctx
    expect(info.capabilities.input).toEqual(["text"]); // default
    expect(info.capabilities.tools).toBe(true); // default
    expect(info.variants).toEqual([]);
  });
});

describe("variant derivation", () => {
  const p = qwenProps();

  it("Qwen fixture → exactly low/medium/xhigh/no-think with chat_template_kwargs", () => {
    expect(deriveVariants(llamaSource(p), opts())).toEqual([
      { id: "low", settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" } } },
      { id: "medium", settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "medium" } } },
      { id: "xhigh", settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh" } } },
      { id: "no-think", settings: { chat_template_kwargs: { enable_thinking: false } } },
    ]);
  });

  it("supports_reasoning_effort false → effort suppressed, no-think still emitted", () => {
    const p2 = { ...p, caps: { ...p.caps, supports_reasoning_effort: false } };
    expect(deriveVariants(llamaSource(p2), opts())).toEqual([
      { id: "no-think", settings: { chat_template_kwargs: { enable_thinking: false } } },
    ]);
  });

  it("older builds without the levels field → no effort variants, no-think remains", () => {
    const p3 = qwenLegacyProps();
    expect(p3.caps.supports_reasoning_effort).toBe(true);
    expect(p3.effortLevels).toEqual([]);
    expect(deriveVariants(llamaSource(p3), opts())).toEqual([
      { id: "no-think", settings: { chat_template_kwargs: { enable_thinking: false } } },
    ]);
  });

  it("no effort and no enable_thinking → no variants", () => {
    expect(deriveVariants(llamaSource(plainProps()), opts())).toEqual([]);
  });

  it("autoVariants false → defaults.variants (no derivation)", () => {
    const o = opts({ autoVariants: false, defaults: { ...BUILTIN_PROVIDER_OPTIONS.defaults, variants: [{ id: "fixed" }] } });
    expect(deriveModel(loadedEntry(), p, o, undefined)!.variants.map((v) => v.id)).toEqual(["fixed"]);
  });

  it("no props → defaults.variants / []", () => {
    expect(deriveModel(loadedEntry(), null, opts(), undefined)!.variants).toEqual([]);
    const o = opts({ defaults: { ...BUILTIN_PROVIDER_OPTIONS.defaults, variants: [{ id: "d1" }] } });
    expect(deriveModel(loadedEntry(), null, o, undefined)!.variants.map((v) => v.id)).toEqual(["d1"]);
  });

  it("noThinkVariant false → no no-think", () => {
    expect(deriveVariants(llamaSource(p), opts({ noThinkVariant: false })).map((v) => v.id)).toEqual(["low", "medium", "xhigh"]);
  });

  it("variantReasoningEfforts restricts (still intersected with the derived set)", () => {
    expect(deriveVariants(llamaSource(p), opts({ variantReasoningEfforts: ["low"] })).map((v) => v.id)).toEqual(["low", "no-think"]);
    expect(deriveVariants(llamaSource(p), opts({ variantReasoningEfforts: ["bogus"] })).map((v) => v.id)).toEqual(["no-think"]);
  });

  it("explicit override variants beat auto-derivation in loaded and unloaded states", () => {
    const o = opts({ overrides: { m: { variants: [{ id: "curated", settings: { k: 1 } }] } } });
    const loaded = deriveModel(loadedEntry(), qwenProps(), o, o.overrides["m"])!;
    const unloaded = deriveModel(unloadedEntry(), qwenProps(), o, o.overrides["m"])!;
    for (const m of [loaded, unloaded]) {
      expect(m.variants).toEqual([{ id: "curated", settings: { k: 1 } }]);
    }
  });
});

describe("extraVariants merging", () => {
  const o = (extra: unknown) => opts({ overrides: { m: { extraVariants: extra as never } } });

  it("appends to the derived set (derived order kept)", () => {
    const info = deriveModel(loadedEntry(), qwenProps(), o([{ id: "turbo", settings: { x: 1 } }]), o([{ id: "turbo", settings: { x: 1 } }]).overrides["m"])!;
    expect(info.variants.map((v) => v.id)).toEqual(["low", "medium", "xhigh", "no-think", "turbo"]);
  });

  it("a same-id extra replaces the derived entry", () => {
    const ovr = [{ id: "low", settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "custom" } } }];
    const info = deriveModel(loadedEntry(), qwenProps(), o(ovr), o(ovr).overrides["m"])!;
    expect(info.variants.map((v) => v.id)).toEqual(["low", "medium", "xhigh", "no-think"]);
    expect(info.variants[0]!.settings).toEqual({ chat_template_kwargs: { enable_thinking: true, reasoning_effort: "custom" } });
  });

  it("composes with an explicit variants base (replace, then merge)", () => {
    const o2 = opts({
      overrides: {
        m: {
          variants: [{ id: "a", settings: {} }],
          extraVariants: [{ id: "a", settings: { rep: true } }, { id: "b", settings: {} }],
        },
      },
    });
    const info = deriveModel(loadedEntry(), qwenProps(), o2, o2.overrides["m"])!;
    expect(info.variants).toEqual([
      { id: "a", settings: { rep: true } },
      { id: "b", settings: {} },
    ]);
  });

  it("mergeExtras unit behavior", () => {
    const base = [{ id: "x" }, { id: "y" }];
    expect(mergeExtras(base, undefined)).toEqual([{ id: "x" }, { id: "y" }]);
    expect(mergeExtras(base, [])).toEqual([{ id: "x" }, { id: "y" }]);
    expect(mergeExtras(base, [{ id: "y", settings: { s: 1 } }, { id: "z" }])).toEqual([
      { id: "x" },
      { id: "y", settings: { s: 1 } },
      { id: "z" },
    ]);
  });
});

describe("overrides precedence", () => {
  it("name / limit / capabilities / disabled all apply", () => {
    const o = opts({
      overrides: {
        m: {
          name: "Over",
          limit: { context: 111, output: 222 },
          capabilities: { tools: false, input: ["text"], output: ["text"] },
          disabled: true,
        },
      },
    });
    const info = deriveModel(loadedEntry(), qwenProps(), o, o.overrides["m"])!;
    expect(info.name).toBe("Over");
    expect(info.limit).toEqual({ context: 111, output: 222 });
    expect(info.capabilities.tools).toBe(false);
    expect(info.enabled).toBe(false);
  });

  it("no override → full derivation unchanged", () => {
    const info = deriveModel(loadedEntry(), qwenProps(), opts(), undefined)!;
    expect(info.enabled).toBe(true);
  });
});

describe("aliases", () => {
  const targetId = "qwen3.8-27b-q5xl-dflash2";
  const baseOpts = (aliases: Options["aliases"]) => opts({ aliases });

  it("string-form alias: own id, target modelID, inherited props-derived values", () => {
    const o = baseOpts({ "qwen-fast": targetId });
    const ctx = dctx();
    const models = buildInventory(routerEntries(), new Map([[targetId, qwenProps()]]), o, ctx);
    const alias = models.find((m) => m.id === "qwen-fast")!;
    const target = models.find((m) => m.id === targetId)!;
    expect(ctx.errors).toEqual([]);
    expect(alias).toBeDefined();
    expect(alias.modelID).toBe(targetId);
    expect(alias.name).toBe("Qwen Fast"); // prettified alias key
    // inherited props-derived values: same projection reused
    expect(alias.limit.context).toBe(target.limit.context);
    expect(alias.capabilities).toEqual(target.capabilities);
    expect(alias.variants).toEqual(target.variants);
    expect(alias.enabled).toBe(true);
    expect(models).toHaveLength(5); // 4 discovered + 1 alias
  });

  it("object-form alias applies alias-level overrides on top", () => {
    const o = baseOpts({
      "qwen-fast": {
        model: targetId,
        name: "Fast Qwen",
        variants: [{ id: "fast-only" }],
        limit: { context: 32000 },
      },
    });
    const models = buildInventory(routerEntries(), new Map([[targetId, qwenProps()]]), o, dctx());
    const alias = models.find((m) => m.id === "qwen-fast")!;
    expect(alias.name).toBe("Fast Qwen");
    expect(alias.limit.context).toBe(32000);
    expect(alias.variants).toEqual([{ id: "fast-only" }]);
    expect(alias.capabilities).toEqual(models.find((m) => m.id === targetId)!.capabilities); // still inherited
  });

  it("target absent this poll → alias omitted (one warn, no error)", () => {
    const o = baseOpts({ ghost: "not-in-list" });
    const ctx = dctx();
    const models = buildInventory(routerEntries(), new Map(), o, ctx);
    expect(models.find((m) => m.id === "ghost")).toBeUndefined();
    expect(ctx.warnings.some((w) => w.includes("ghost"))).toBe(true);
    expect(ctx.errors).toEqual([]);
  });

  it("alias key colliding with a discovered id → rejected (one error, no entry)", () => {
    const o = baseOpts({ [targetId]: "other" });
    const ctx = dctx();
    const models = buildInventory(routerEntries(), new Map(), o, ctx);
    expect(models.filter((m) => m.id === targetId)).toHaveLength(1); // only the discovered one
    expect(ctx.errors.some((e) => e.includes("collides"))).toBe(true);
  });

  it("alias of an enabled: false target inherits false; explicit disabled: false re-enables", () => {
    const o = baseOpts({
      "qwen-fast": { model: targetId, disabled: false },
      "qwen-slow": targetId,
    });
    const o2 = { ...o, overrides: { [targetId]: { disabled: true } } };
    const ctx = dctx();
    const models = buildInventory(routerEntries(), new Map([[targetId, qwenProps()]]), o2, ctx);
    const target = models.find((m) => m.id === targetId)!;
    const fast = models.find((m) => m.id === "qwen-fast")!;
    const slow = models.find((m) => m.id === "qwen-slow")!;
    expect(target.enabled).toBe(false);
    expect(fast.enabled).toBe(true); // explicit override wins
    expect(slow.enabled).toBe(false); // inherited
  });

  it("alias of a hidden target (includeUnloaded: false) is not emitted", () => {
    const o = baseOpts({ "m-alias": "m" });
    const entries = [unloadedEntry()];
    const models = buildInventory(entries, new Map(), opts({ includeUnloaded: false, aliases: o.aliases }), dctx());
    expect(models).toEqual([]); // target hidden → alias skipped
  });
});

describe("exclusion filter (excludeModels)", () => {
  const mk = (id: string): ModelEntry => entry(id);
  const ids = (es: readonly ModelEntry[]): string[] => es.map((e) => e.id);

  it("null pattern keeps every entry (order preserved)", () => {
    expect(ids(filterExcluded([mk("a"), mk("b")], null))).toEqual(["a", "b"]);
  });

  it("default pattern drops the models-- prefix, keeps everything else", () => {
    const es = [mk("qwen3.8-27b"), mk("models--org--repo"), mk("models--x"), mk("inkling")];
    expect(ids(filterExcluded(es, BUILTIN_PROVIDER_OPTIONS.excludeModels))).toEqual(["qwen3.8-27b", "inkling"]);
  });

  it("custom pattern; .test semantics (unanchored = substring match)", () => {
    const es = [mk("qwen-a"), mk("mistral-7b"), mk("qwenb-extra")];
    expect(ids(filterExcluded(es, "^qwen"))).toEqual(["mistral-7b"]);
    expect(ids(filterExcluded(es, "qwen"))).toEqual(["mistral-7b"]);
  });

  it("excluded entries are absent from the inventory; an alias targeting one is skipped (one warn, no error)", () => {
    const es = [
      entry("qwen3.8-27b-q5xl-dflash2", { status: { value: "loaded", args: [] } }),
      entry("models--org--repo"),
    ];
    const o = opts({ aliases: { "m-alias": "models--org--repo" } });
    const ctx = dctx();
    const models = buildInventory(filterExcluded(es, o.excludeModels), new Map(), o, ctx);
    expect(models.map((m) => m.id)).toEqual(["qwen3.8-27b-q5xl-dflash2"]);
    expect(ctx.warnings.some((w) => w.includes("m-alias"))).toBe(true);
    expect(ctx.errors).toEqual([]);
  });

  it("a pattern matching no id keeps the full list", () => {
    const es = [mk("a"), mk("b")];
    expect(ids(filterExcluded(es, "^zzz"))).toEqual(["a", "b"]);
  });
});

describe("unloaded policies", () => {
  const e = unloadedEntry();

  it("default: included and enabled", () => {
    expect(deriveModel(e, null, opts(), undefined)!.enabled).toBe(true);
  });

  it("includeUnloaded: false → hidden (null)", () => {
    expect(deriveModel(e, null, opts({ includeUnloaded: false }), undefined)).toBeNull();
  });

  it("disableUnloaded: true → visible but enabled: false", () => {
    expect(deriveModel(e, null, opts({ disableUnloaded: true }), undefined)!.enabled).toBe(false);
  });

  it("transient states (loading etc.) stay selectable even with disableUnloaded", () => {
    for (const v of ["loading", "downloading", "downloaded"]) {
      const t = entry("m", { status: { value: v, args: [] } });
      expect(deriveModel(t, null, opts({ disableUnloaded: true }), undefined)!.enabled, v).toBe(true);
    }
  });

  it("disableUnloaded + override disabled: false → explicitly enabled", () => {
    const o = opts({ disableUnloaded: true, overrides: { m: { disabled: false } } });
    expect(deriveModel(e, null, o, o.overrides["m"])!.enabled).toBe(true);
  });
});

describe("selectProps", () => {
  const fa = { ...qwenProps(), n_ctx: 1 };
  const ca = { ...qwenProps(), n_ctx: 2 };
  const cb = { ...qwenProps(), n_ctx: 3 };
  const fresh = new Map([["a", fa]]);
  const cache = {
    a: { at: 1, props: ca, ctxSize: 160000 },
    b: { at: 1, props: cb, ctxSize: 160000 },
  };

  it("fresh beats cache when both present for an id", () => {
    expect(selectProps("a", fresh, cache)).toBe(fa);
  });

  it("cache used when no fresh projection", () => {
    expect(selectProps("b", fresh, cache)).toBe(cb);
  });

  it("null when neither exists", () => {
    expect(selectProps("c", fresh, cache)).toBeNull();
  });
});

describe("cached vs fresh props: mapping is source-agnostic", () => {
  it("a cached projection (identical content) yields the same Model.Info as a fresh one", () => {
    const fresh = qwenProps();
    // simulate the cache round-trip: JSON serialization/deserialization
    const cached = JSON.parse(JSON.stringify(fresh)) as ModelProps;
    const e = loadedEntry();
    const a = deriveModel(e, fresh, opts(), undefined)!;
    const b = deriveModel(e, cached, opts(), undefined)!;
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("different content is visible (mapping uses whatever projection it is given)", () => {
    const e = loadedEntry();
    const small = { ...qwenProps(), n_ctx: 4096 };
    const a = deriveModel(e, qwenProps(), opts(), undefined)!;
    const b = deriveModel(e, small, opts(), undefined)!;
    expect(a.limit.context).not.toBe(b.limit.context);
  });

  it("invalidated cache (treated as absent) → fallback path, not an error", () => {
    const info = deriveModel(unloadedEntry(), null, opts(), undefined);
    expect(info).not.toBeNull();
    expect(info!.limit.context).toBe(160000); // --ctx-size fallback
  });
});

describe("Basalt inventory mapping", () => {
  const thinkId = "basalt-think-27b";
  const props = new Map([[thinkId, basaltProps()]]);

  it("maps all rows with list-level reasoning and props-derived limits/capabilities", () => {
    const ctx = dctx();
    const models = buildInventory(basaltEntries(), props, opts(), ctx, "basalt");
    expect(ctx.errors).toEqual([]);
    expect(models.map((m) => m.id)).toEqual([
      "basalt-think-27b",
      "basalt-asleep-13b",
      "basalt-loading-7b",
      "basalt-failed-3b",
    ]);
    const think = models.find((m) => m.id === thinkId)!;
    expect(think.limit.context).toBe(163840); // props n_ctx wins over list meta
    expect(think.capabilities.input).toEqual(["text", "image", "video"]);
    expect(think.capabilities.tools).toBe(true); // supports_tool_calls satisfies tools
    expect(think.variants).toEqual([
      { id: "low", settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" } } },
      { id: "high", settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" } } },
      { id: "xhigh", settings: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh" } } },
      { id: "no-think", settings: { chat_template_kwargs: { enable_thinking: false } } },
    ]);
    expect(think.enabled).toBe(true);
  });

  it("asleep status loaded is not unloaded; unloaded rows derive variants without props", () => {
    const ctx = dctx();
    const models = buildInventory(basaltEntries(), new Map(), opts(), ctx, "basalt");
    const asleep = models.find((m) => m.id === "basalt-asleep-13b")!;
    expect(asleep.enabled).toBe(true);
    expect(asleep.limit.context).toBe(65536); // meta fallback while unloaded/no props
    expect(asleep.variants.map((v) => v.id)).toEqual(["low", "medium", "no-think"]);
    const think = models.find((m) => m.id === thinkId)!;
    expect(think.limit.context).toBe(131072); // meta fallback
    expect(think.variants.map((v) => v.id)).toEqual(["low", "high", "xhigh", "no-think"]);
  });

  it("failed rows obey includeUnloaded / disableUnloaded; loading stays selectable", () => {
    const failed = basaltEntry("basalt-failed-3b");
    const loading = basaltEntry("basalt-loading-7b");
    expect(deriveModel(failed, null, opts(), undefined, undefined, "basalt")!.enabled).toBe(true);
    expect(deriveModel(failed, null, opts({ includeUnloaded: false }), undefined, undefined, "basalt")).toBeNull();
    expect(
      deriveModel(failed, null, opts({ disableUnloaded: true }), undefined, undefined, "basalt")!.enabled,
    ).toBe(false);
    expect(
      deriveModel(loading, null, opts({ disableUnloaded: true }), undefined, undefined, "basalt")!.enabled,
    ).toBe(true);
  });

  it("list tiers without none produce no no-think even when template mentions enable_thinking", () => {
    const loading = basaltEntry("basalt-loading-7b");
    const p = { ...basaltProps(), hasEnableThinking: true };
    const info = deriveModel(loading, p, opts(), undefined, undefined, "basalt")!;
    expect(info.variants.map((v) => v.id)).toEqual(["low", "high"]);
  });

  it("template-derived enable_thinking neither adds nor duplicates Basalt no-think", () => {
    const think = basaltEntry(thinkId);
    const p = { ...basaltProps(), hasEnableThinking: true };
    const withNone = deriveModel(think, p, opts(), undefined, undefined, "basalt")!;
    expect(withNone.variants.filter((v) => v.id === "no-think")).toHaveLength(1);
    const noReasoning = parseModelsList({
      data: [{ id: "basalt-no-reasoning", owned_by: "basalt", status: { value: "loaded" } }],
    })![0]!;
    expect(deriveModel(noReasoning, p, opts(), undefined, undefined, "basalt")!.variants).toEqual([]);
  });

  it("Basalt list none maps to no-think; restrictions and toggles apply", () => {
    const think = basaltEntry(thinkId);
    const p = basaltProps();
    expect(
      deriveModel(think, p, opts({ variantReasoningEfforts: ["low", "xhigh"] }), undefined, undefined, "basalt")!
        .variants.map((v) => v.id),
    ).toEqual(["low", "xhigh", "no-think"]);
    expect(
      deriveModel(think, p, opts({ noThinkVariant: false }), undefined, undefined, "basalt")!
        .variants.map((v) => v.id),
    ).toEqual(["low", "high", "xhigh"]);
  });

  it("autoVariants false falls back to defaults.variants", () => {
    const o = opts({
      autoVariants: false,
      defaults: { ...BUILTIN_PROVIDER_OPTIONS.defaults, variants: [{ id: "fixed" }] },
    });
    const info = deriveModel(basaltEntry(thinkId), null, o, undefined, undefined, "basalt")!;
    expect(info.variants.map((v) => v.id)).toEqual(["fixed"]);
  });
});

describe("prettify", () => {
  it("spaces + title case on - _ and whitespace runs; dots stay (version decimals)", () => {
    expect(prettify("a__b---d")).toBe("A B D");
    expect(prettify("  spaced   out  ")).toBe("Spaced Out");
    expect(prettify("qwen3.8-27b")).toBe("Qwen3.8 27B");
    expect(prettify("mistral-7b-instruct-v0.2")).toBe("Mistral 7B Instruct V0.2");
  });

  it("parameter counts: unit letter capitalized (a prefix too — active MoE params)", () => {
    expect(prettify("qwen-3.8-27b")).toBe("Qwen 3.8 27B");
    expect(prettify("llama-405b")).toBe("Llama 405B");
    expect(prettify("phi-1.5b")).toBe("Phi 1.5B");
    expect(prettify("gemma-1m")).toBe("Gemma 1M");
    expect(prettify("qwen3-30b-a3b")).toBe("Qwen3 30B A3B");
    // digits with no unit letter are not parameter counts
    expect(prettify("qwen3.8")).toBe("Qwen3.8");
    expect(prettify("v0.2")).toBe("V0.2");
  });

  it("quant tags: underscore joins stay whole, tag renders all-caps", () => {
    expect(prettify("qwen3-27b-q5_k_m")).toBe("Qwen3 27B Q5_K_M");
    expect(prettify("qwen3-27b-iq3_xs")).toBe("Qwen3 27B IQ3_XS");
    expect(prettify("model-bf16")).toBe("Model BF16");
    expect(prettify("model-tq1_0")).toBe("Model TQ1_0");
    expect(prettify("model-mxfp4_moe")).toBe("Model MXFP4_MOE");
    // a dash is a word break: the UD prefix splits, the tag stays whole
    expect(prettify("model-ud-q4_k_xl")).toBe("Model Ud Q4_K_XL");
    // shorthands without underscores
    expect(prettify("qwen3.8-27b-q5xl")).toBe("Qwen3.8 27B Q5XL");
    expect(prettify("qwen3.8-27b-q4m")).toBe("Qwen3.8 27B Q4M");
    expect(prettify("model-q4")).toBe("Model Q4");
    // a tag after a dot stays inside the word (dots are never word breaks —
    // the HF cache filename shape name.Q4_K_M keeps the tag whole anyway)
    expect(prettify("model-v0.2.q4_k_m")).toBe("Model V0.2.Q4_K_M");
  });

  it("words whose canonical form is not plain title case take their canonical stylization", () => {
    expect(prettify("qwen3.8-27b-q5xl-dflash2")).toBe("Qwen3.8 27B Q5XL DFlash2");
    expect(prettify("gemma-2b-it")).toBe("Gemma 2B IT");
    expect(prettify("qwen3-vl-8b")).toBe("Qwen3 VL 8B");
    expect(prettify("qwen3-8b-moe")).toBe("Qwen3 8B MoE");
    expect(prettify("qwen3-8b-fp8")).toBe("Qwen3 8B FP8");
    expect(prettify("model-int4-awq")).toBe("Model INT4 AWQ");
    expect(prettify("model-nvfp4")).toBe("Model NVFP4");
    expect(prettify("model-lora-dpo")).toBe("Model LoRA DPO");
    // speculative-decoding method names (llama.cpp --spec-type family)
    expect(prettify("qwen3-4b-dspark")).toBe("Qwen3 4B DSpark");
    expect(prettify("qwen3-4b-eagle3")).toBe("Qwen3 4B EAGLE3");
    expect(prettify("model-mtp")).toBe("Model MTP");
    expect(prettify("model-lilicorr")).toBe("Model LiLiCorr");
    // a digit run after a known word keeps its stylization
    expect(prettify("dflash2")).toBe("DFlash2");
  });

  it("words whose canonical form is plain title case need no table entry", () => {
    expect(prettify("qwen3-30b-a3b-instruct-gguf")).toBe("Qwen3 30B A3B Instruct GGUF");
    expect(prettify("qwen3-vl-8b-thinking")).toBe("Qwen3 VL 8B Thinking");
    expect(prettify("gemma-2b-base")).toBe("Gemma 2B Base");
    expect(prettify("qwen3-8b-chat")).toBe("Qwen3 8B Chat");
    // model-family and organization names are not in the table: title case
    expect(prettify("unsloth-qwen3-8b")).toBe("Unsloth Qwen3 8B");
  });

  it("already-styled input is stable (prettify is idempotent)", () => {
    const ids = [
      "qwen3.8-27b-q5xl-dflash2",
      "qwen3-30b-a3b-instruct-gguf",
      "qwen3-27b-q5_k_m",
      "gemma-2b-it",
      "phi-1.5b",
      "qwen3-4b-dspark",
      "qwen3-4b-eagle3",
      "model-lilicorr",
    ];
    for (const id of ids) {
      expect(prettify(prettify(id))).toBe(prettify(id));
    }
  });
});
