import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  evictAndValidate,
  fetchProps,
  parseProps,
  propsEqual,
  type ModelProps,
  type PropsCache,
  type PropsCacheEntry,
} from "../props.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

/** Current-build router fixture: caps on, `reasoning_effort_levels` present. */
const qwen = (): ModelProps => parseProps(fixture("router-props-loaded.json"))!;
/** Older-build router fixture: same template, caps on, no levels field. */
const qwenLegacy = (): ModelProps => parseProps(fixture("router-props-loaded-legacy.json"))!;

function stubFetch(status: number, body: unknown | string): typeof fetch {
  return (vi.fn(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  )) as unknown as typeof fetch;
}

describe("parseProps: whitelist projection (Qwen fixture)", () => {
  it("projects exactly the whitelisted fields", () => {
    expect(Object.keys(qwen()).sort()).toEqual(
      ["caps", "effortLevels", "hasEnableThinking", "is_sleeping", "modalities", "n_ctx"].sort(),
    );
  });

  it("reads n_ctx, caps, modalities, is_sleeping", () => {
    const p = qwen();
    expect(p.n_ctx).toBe(160000);
    expect(p.caps).toEqual({
      supports_tools: true,
      supports_tool_calls: true,
      supports_parallel_tool_calls: true,
      supports_object_arguments: true,
      supports_reasoning_effort: true,
      supports_preserve_reasoning: true,
      supports_system_role: true,
      supports_string_content: true,
      supports_typed_content: true,
    });
    expect(p.modalities).toEqual({ vision: true, video: true, audio: false });
    expect(p.is_sleeping).toBe(false);
  });

  it("effortLevels: the service field, in the server's own order", () => {
    // the fixture mirrors the service: guard ('xhigh','medium','low'), the
    // 'high' alias collapsing into the xhigh render, minimal/max/none raising
    expect(qwen().effortLevels).toEqual(["low", "medium", "xhigh"]);
  });

  it("effortLevels: older builds without the field degrade to none", () => {
    const p = qwenLegacy();
    expect(p.caps.supports_reasoning_effort).toBe(true);
    expect(p.effortLevels).toEqual([]);
  });

  it("effortLevels: capability off → empty even if the field is present", () => {
    const p = parseProps({
      chat_template_caps: { supports_reasoning_effort: false, reasoning_effort_levels: ["low", "medium"] },
    })!;
    expect(p.effortLevels).toEqual([]);
  });

  it("effortLevels: malformed field degrades defensively (order kept, junk dropped)", () => {
    const base = { chat_template_caps: { supports_reasoning_effort: true } };
    expect(parseProps({ ...base, chat_template_caps: { ...base.chat_template_caps, reasoning_effort_levels: "low" } })!.effortLevels).toEqual([]);
    expect(
      parseProps({ ...base, chat_template_caps: { ...base.chat_template_caps, reasoning_effort_levels: ["medium", 42, "", "medium", "xhigh"] } })!
        .effortLevels,
    ).toEqual(["medium", "xhigh"]);
    expect(parseProps({ ...base, chat_template_caps: { ...base.chat_template_caps, reasoning_effort_levels: [] } })!.effortLevels).toEqual([]);
  });

  it("hasEnableThinking reflects the template", () => {
    const raw = fixture("router-props-loaded.json") as Record<string, unknown>;
    expect(qwen().hasEnableThinking).toBe(true);
    expect(parseProps({ ...raw, chat_template: "no thinking here" })!.hasEnableThinking).toBe(false);
    expect(parseProps({ ...raw, chat_template: undefined })!.hasEnableThinking).toBe(false);
  });

  it("hygiene: no chat_template key, no __media__, no marker, no template text in the projection (R7)", () => {
    const serialized = JSON.stringify(qwen());
    expect(serialized).not.toContain("chat_template");
    expect(serialized).not.toContain("__media__");
    expect(serialized).not.toContain("MEDIA-MARKER-SENTINEL");
    expect(serialized).not.toContain("abridged fixture"); // template prose
    expect(serialized).not.toContain("Supported types are"); // template error string
    // the full fixture JSON does contain them — the parse boundary is what drops them
    const raw = JSON.stringify(fixture("router-props-loaded.json"));
    expect(raw).toContain("__media__");
  });
});

describe("parseProps: defensive parsing", () => {
  it("non-objects → null", () => {
    expect(parseProps(null)).toBeNull();
    expect(parseProps("str")).toBeNull();
    expect(parseProps(42)).toBeNull();
    expect(parseProps([])).toBeNull();
  });

  it("empty object → safe-default projection (partial, not null)", () => {
    const p = parseProps({});
    expect(p!.n_ctx).toBeNull();
    expect(p!.is_sleeping).toBe(false);
    expect(p!.modalities).toEqual({ vision: false, video: false, audio: false });
    expect(p!.caps.supports_tools).toBe(false);
    expect(p!.hasEnableThinking).toBe(false);
    expect(p!.effortLevels).toEqual([]);
  });

  it("bad sub-objects degrade field by field", () => {
    const p = parseProps({
      default_generation_settings: { n_ctx: "big" },
      modalities: "vision?",
      is_sleeping: "yes",
      chat_template_caps: null,
      chat_template: 42,
    })!;
    expect(p.n_ctx).toBeNull();
    expect(p.modalities).toEqual({ vision: false, video: false, audio: false });
    expect(p.is_sleeping).toBe(false);
    expect(p.hasEnableThinking).toBe(false);
    expect(p.effortLevels).toEqual([]);
  });
});

describe("fetchProps (injected fetch)", () => {
  it("200 + valid body → projection", async () => {
    const res = await fetchProps("http://x/props", {}, 1000, stubFetch(200, fixture("router-props-loaded.json")));
    expect(res.error).toBeNull();
    expect(res.props!.n_ctx).toBe(160000);
    expect(res.props!.effortLevels).toEqual(["low", "medium", "xhigh"]);
  });

  it("error body → bounded `HTTP <status>: <error.message>` ", async () => {
    const res = await fetchProps(
      "http://x/props",
      {},
      1000,
      stubFetch(400, { error: { code: 400, message: "model is not loaded", type: "invalid_request_error" } }),
    );
    expect(res.props).toBeNull();
    expect(res.error).toBe("HTTP 400: model is not loaded");
  });

  it("500 / other non-2xx → bounded error text, never the body", async () => {
    const res = await fetchProps("http://x/props", {}, 1000, stubFetch(500, "jinja source snippet leak"));
    expect(res.props).toBeNull();
    expect(res.error).toBe("HTTP 500: unknown error");
  });

  it("200 + non-JSON → unparseable error", async () => {
    const res = await fetchProps("http://x/props", {}, 1000, stubFetch(200, "<html>"));
    expect(res.props).toBeNull();
    expect(res.error).toBe("unparseable props response");
  });

  it("network failure → null props, bounded error", async () => {
    const f = vi.fn(async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    const res = await fetchProps("http://x/props", {}, 1000, f);
    expect(res.props).toBeNull();
    expect(res.error).toBe("network error or timeout");
  });
});

describe("plain-server props (universal shape)", () => {
  it("projects to the identical shape (is_sleeping false)", () => {
    const p = parseProps(fixture("plain-props.json"))!;
    expect(Object.keys(p).sort()).toEqual(
      ["caps", "effortLevels", "hasEnableThinking", "is_sleeping", "modalities", "n_ctx"].sort(),
    );
    expect(p.n_ctx).toBe(4096);
    expect(p.is_sleeping).toBe(false);
    expect(p.modalities).toEqual({ vision: false, video: false, audio: false });
    expect(p.hasEnableThinking).toBe(false);
    expect(p.caps.supports_reasoning_effort).toBe(false);
    expect(p.effortLevels).toEqual([]);
  });

  it("is_sleeping true flips only that field", () => {
    const p = parseProps(fixture("plain-props.json"))!;
    const asleep = parseProps({ ...(fixture("plain-props.json") as Record<string, unknown>), is_sleeping: true })!;
    expect(asleep.is_sleeping).toBe(true);
    const { is_sleeping: _a, ...restA } = asleep;
    const { is_sleeping: _b, ...restB } = p;
    expect(restA).toEqual(restB);
  });
});

describe("parseProps: Basalt reduced caps projection", () => {
  const basalt = (): ModelProps => parseProps(fixture("basalt-props-loaded.json"))!;

  it("supports_tool_calls satisfies tools even without supports_tools", () => {
    const p = basalt();
    const raw = fixture("basalt-props-loaded.json") as Record<string, unknown>;
    expect((raw["chat_template_caps"] as Record<string, unknown>)["supports_tools"]).toBeUndefined();
    expect(p.caps.supports_tools).toBe(true);
    expect(p.caps.supports_tool_calls).toBe(true);
    expect(p.caps.supports_parallel_tool_calls).toBe(true);
    expect(p.caps.supports_object_arguments).toBe(false);
    expect(p.caps.supports_reasoning_effort).toBe(true);
    expect(p.caps.supports_preserve_reasoning).toBe(true);
    expect(p.caps.supports_system_role).toBe(true);
    expect(p.caps.supports_string_content).toBe(false);
    expect(p.caps.supports_typed_content).toBe(false);
    expect(p.effortLevels).toEqual([]); // tiers come from the model list, not props
  });

  it("projects n_ctx and modalities; drops template, card, and path", () => {
    const p = basalt();
    expect(p.n_ctx).toBe(163840);
    expect(p.modalities).toEqual({ vision: true, video: true, audio: false });
    expect(p.is_sleeping).toBe(false);
    const serialized = JSON.stringify(p);
    expect(serialized).not.toContain("chat_template");
    expect(serialized).not.toContain("__media__");
    expect(serialized).not.toContain("MEDIA-MARKER-SENTINEL");
    expect(serialized).not.toContain("fixture template");
    expect(serialized).not.toContain("fixture-card");
    expect(serialized).not.toContain("fixture-model-path");
  });

  it("either tool flag alone satisfies supports_tools", () => {
    expect(parseProps({ chat_template_caps: { supports_tool_calls: true } })!.caps.supports_tools).toBe(true);
    expect(parseProps({ chat_template_caps: { supports_tools: true } })!.caps.supports_tools).toBe(true);
    expect(
      parseProps({ chat_template_caps: { supports_tools: false, supports_tool_calls: false } })!.caps
        .supports_tools,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Pure props-cache helpers
// ---------------------------------------------------------------------------

describe("propsEqual / cache merge hygiene", () => {
  it("ignores the `at` timestamp, compares content", () => {
    const a: ModelProps = { ...qwen(), effortLevels: ["low"] };
    expect(propsEqual(a, { ...a })).toBe(true);
    expect(propsEqual(a, { ...a, n_ctx: 999999 })).toBe(false);
    expect(propsEqual(a, { ...a, effortLevels: ["high"] })).toBe(false);
  });

  it("a serialized cache holds only whitelisted scalars (R7 holds for storage too)", () => {
    const cache: PropsCache = {
      "qwen3.8-27b-q5xl-dflash2": { at: 1234, props: qwen(), ctxSize: 262144 },
    };
    const serialized = JSON.stringify(cache);
    expect(serialized).not.toContain("chat_template");
    expect(serialized).not.toContain("__media__");
    expect(serialized).not.toContain("MEDIA-MARKER-SENTINEL");
    expect(serialized).not.toContain("abridged fixture");
    expect(serialized).not.toContain("raise_exception");
  });
});

describe("evictAndValidate", () => {
  const entry = (n_ctx: number | null, ctxSize: number | null = n_ctx): PropsCacheEntry => ({
    at: 1,
    props: { ...qwen(), n_ctx, effortLevels: [] },
    ctxSize,
  });

  it("keeps entries whose id is live and whose recorded --ctx-size is unchanged", () => {
    const { cache, dirty } = evictAndValidate(
      { a: entry(160000, 160000), b: entry(4096, 4096) },
      new Map([
        ["a", 160000],
        ["b", 4096],
        ["c", null],
      ]),
    );
    expect(Object.keys(cache).sort()).toEqual(["a", "b"]);
    expect(dirty).toBe(false);
  });

  it("keeps an entry whose runtime n_ctx differs from the arg (server padding, per-slot split)", () => {
    // the arg is unchanged; the runtime value legitimately differs — not a repoint
    const { cache, dirty } = evictAndValidate(
      { a: entry(500224, 500000), b: entry(250112, 500000) },
      new Map([
        ["a", 500000],
        ["b", 500000],
      ]),
    );
    expect(Object.keys(cache).sort()).toEqual(["a", "b"]);
    expect(dirty).toBe(false);
  });

  it("evicts ids absent from the live list", () => {
    const { cache, dirty } = evictAndValidate(
      { a: entry(160000, 160000), b: entry(4096, 4096) },
      new Map([["a", 160000]]),
    );
    expect(Object.keys(cache)).toEqual(["a"]);
    expect(dirty).toBe(true);
  });

  it("drops an entry whose --ctx-size changed since the fetch (preset repointed)", () => {
    const { cache, dirty } = evictAndValidate(
      { a: entry(500224, 500000) },
      new Map([["a", 8192]]),
    );
    expect(Object.keys(cache)).toEqual([]);
    expect(dirty).toBe(true);
  });

  it("drops a legacy entry (no recorded ctxSize) once the arg is present", () => {
    const { cache, dirty } = evictAndValidate(
      { a: entry(500224, null) },
      new Map([["a", 500000]]),
    );
    expect(Object.keys(cache)).toEqual([]);
    expect(dirty).toBe(true);
  });

  it("the guard is inert when status.args is absent on both sides (plain servers)", () => {
    const { cache, dirty } = evictAndValidate(
      { a: entry(160000, null) },
      new Map([["a", null]]),
    );
    expect(Object.keys(cache)).toEqual(["a"]);
    expect(dirty).toBe(false);
  });

  it("the guard ignores n_ctx entirely (null or not)", () => {
    const { cache, dirty } = evictAndValidate({ a: entry(null, 160000) }, new Map([["a", 160000]]));
    expect(Object.keys(cache)).toEqual(["a"]);
    expect(dirty).toBe(false);
  });
});
