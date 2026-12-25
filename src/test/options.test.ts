import { describe, expect, it } from "vitest";
import {
  BUILTIN_PROVIDER_OPTIONS,
  resolveOptions,
  stripJsonc,
  type ProviderOptions,
} from "../options.js";

const LEGACY_FILE = `
{
  // a line comment with "quotes" and /* nothing */ inside
  "providerID": "gpuz",          // trailing comment
  "refreshMs": 60000,
  "defaults": {
    "limit": { "context": 8192 }, // only context set; output falls back
    /* block
       comment */
    "capabilities": { "input": ["text", "image"] }
  },
  "overrides": {
    "qwen-a": { "name": "Qwen A", "limit": { "context": 4096 } },
    "qwen-b": { "disabled": true }
  },
  "aliases": { "fast": "qwen-a" },
  "urlLike": "http://example.com/a//b", // not a comment
  "strWithStar": "a /* not a comment */ b"
}
`;

const MAP_FILE = `
{
  // a line comment with "quotes" and /* nothing */ inside
  "gpuz": {
    "url": "http://gpuz.local:8080", // trailing comment
    "refreshMs": 60000,
    "defaults": {
      "limit": { "context": 8192 }, // only context set; output falls back
      /* block
         comment */
      "capabilities": { "input": ["text", "image"] }
    },
    "overrides": {
      "qwen-a": { "name": "Qwen A", "limit": { "context": 4096 } },
      "qwen-b": { "disabled": true }
    },
    "aliases": { "fast": "qwen-a" },
    "urlLike": "http://example.com/a//b", // not a comment
    "strWithStar": "a /* not a comment */ b"
  },
  "b": "http://b.local:9090"
}
`;

describe("stripJsonc", () => {
  it("removes line comments, block comments and trailing commas", () => {
    const out = stripJsonc(LEGACY_FILE);
    expect(JSON.parse(out)).toMatchObject({ providerID: "gpuz", refreshMs: 60000 });
  });

  it("keeps // and /* inside string literals", () => {
    const parsed = JSON.parse(stripJsonc(MAP_FILE)) as Record<string, unknown>;
    const gpuz = parsed["gpuz"] as Record<string, unknown>;
    expect(gpuz["urlLike"]).toBe("http://example.com/a//b");
    expect(gpuz["strWithStar"]).toBe("a /* not a comment */ b");
  });
});

describe("resolveOptions: map form", () => {
  it("resolves each provider from its entry; built-ins fill the gaps", () => {
    const o = resolveOptions({ gpuz: {} }, null);
    expect(Object.keys(o)).toEqual(["gpuz"]);
    expect(o.gpuz).toEqual(BUILTIN_PROVIDER_OPTIONS);
  });

  it("reads a bare-string entry as { url } shorthand", () => {
    const o = resolveOptions({ gpuz: "http://a:8080" }, null);
    expect(o.gpuz!.url).toBe("http://a:8080");
    expect(o.gpuz!.refreshMs).toBe(BUILTIN_PROVIDER_OPTIONS.refreshMs);
  });

  it("resolves per key: ctx ▸ file ▸ built-in", () => {
    const o = resolveOptions({ gpuz: { refreshMs: 120000 } }, MAP_FILE);
    expect(o.gpuz!.url).toBe("http://gpuz.local:8080"); // file
    expect(o.gpuz!.refreshMs).toBe(120000); // ctx
    expect(o.gpuz!.timeoutMs).toBe(BUILTIN_PROVIDER_OPTIONS.timeoutMs);
  });

  it("unions provider ids across sources", () => {
    const o = resolveOptions({ other: "http://c:1" }, MAP_FILE);
    expect(Object.keys(o).sort()).toEqual(["b", "gpuz", "other"]);
    expect(o.other!.url).toBe("http://c:1");
  });

  it("validates url (http/https with a host; invalid falls back)", () => {
    expect(resolveOptions({ gpuz: { url: "ftp://x" } }, null).gpuz!.url).toBeNull();
    expect(resolveOptions({ gpuz: { url: "8080" } }, null).gpuz!.url).toBeNull();
    expect(resolveOptions({ gpuz: { url: "" } }, null).gpuz!.url).toBeNull();
    expect(resolveOptions({ gpuz: { url: "https://h:8443" } }, null).gpuz!.url).toBe(
      "https://h:8443",
    );
  });

  it("merges headers per key (ctx ▸ file; invalid ctx value falls back)", () => {
    const o = resolveOptions(
      { gpuz: { headers: { Authorization: "Bearer c", "X-Extra": "1" } } },
      JSON.stringify({ gpuz: { headers: { Authorization: "Bearer f" } } }),
    );
    expect(o.gpuz!.headers).toEqual({ Authorization: "Bearer c", "X-Extra": "1" });
    const o2 = resolveOptions(
      { gpuz: { headers: { X: 42 } } },
      JSON.stringify({ gpuz: { headers: { X: "f" } } }),
    );
    expect(o2.gpuz!.headers).toEqual({ X: "f" });
  });

  it("skips provider entries that are neither string nor object", () => {
    const o = resolveOptions({ a: 42, b: null, c: ["x"], gpuz: {} }, null);
    expect(Object.keys(o)).toEqual(["gpuz"]);
  });

  it("returns {} when no provider is configured anywhere", () => {
    expect(resolveOptions(undefined, null)).toEqual({});
    expect(resolveOptions({}, "")).toEqual({});
  });

  it("resolves the full option set for one provider", () => {
    const o = resolveOptions(
      {
        gpuz: {
          url: "http://ctx.local:1",
          headers: { Authorization: "Bearer x" },
          modelsPath: "/m",
          propsPath: "/p",
          includeUnloaded: false,
          disableUnloaded: true,
          excludeModels: "^ctx-excl",
          refreshMs: 1000,
          sse: false,
          timeoutMs: 250,
          autoVariants: false,
          noThinkVariant: false,
          propsForUnloaded: "autoload",
          propsCache: false,
        },
      },
      null,
    );
    expect(o).toEqual({
      gpuz: {
        ...BUILTIN_PROVIDER_OPTIONS,
        url: "http://ctx.local:1",
        headers: { Authorization: "Bearer x" },
        modelsPath: "/m",
        propsPath: "/p",
        includeUnloaded: false,
        disableUnloaded: true,
        excludeModels: "^ctx-excl",
        refreshMs: 1000,
        sse: false,
        timeoutMs: 250,
        autoVariants: false,
        noThinkVariant: false,
        propsForUnloaded: "autoload",
        propsCache: false,
      },
    });
  });
});

describe("resolveOptions: legacy form (providerID key)", () => {
  it("reads a flat entry as one provider named by providerID", () => {
    const o = resolveOptions({ providerID: "gpuz", refreshMs: 120000 }, null);
    expect(Object.keys(o)).toEqual(["gpuz"]);
    expect(o.gpuz!.refreshMs).toBe(120000);
    expect(o.gpuz!.url).toBeNull();
  });

  it("merges per key against a legacy file (ctx ▸ file)", () => {
    const o = resolveOptions({ providerID: "gpuz", refreshMs: 120000 }, LEGACY_FILE);
    expect(Object.keys(o)).toEqual(["gpuz"]);
    expect(o.gpuz!.refreshMs).toBe(120000); // ctx
    expect(o.gpuz!.defaults.limit.context).toBe(8192); // file
    expect(o.gpuz!.overrides).toEqual({
      "qwen-a": { name: "Qwen A", limit: { context: 4096 } },
      "qwen-b": { disabled: true },
    });
  });

  it("mixes a map-form ctx and a legacy file for the same provider", () => {
    const o = resolveOptions({ gpuz: { sse: false } }, LEGACY_FILE);
    expect(o.gpuz!.sse).toBe(false); // ctx
    expect(o.gpuz!.refreshMs).toBe(60000); // file (legacy entry)
  });
});

describe("resolveOptions: invalid values fall back (no throw)", () => {
  it("invalid ctx value falls back to file value", () => {
    const o = resolveOptions({ gpuz: { refreshMs: "soon" } }, MAP_FILE);
    expect(o.gpuz!.refreshMs).toBe(60000); // file
  });

  it("invalid ctx and file values fall back to built-in", () => {
    const o = resolveOptions(
      { gpuz: { timeoutMs: -5 } },
      JSON.stringify({ gpuz: { timeoutMs: "nope" } }),
    );
    expect(o.gpuz!.timeoutMs).toBe(BUILTIN_PROVIDER_OPTIONS.timeoutMs);
  });

  it("invalid object sub-values are dropped, valid siblings kept", () => {
    const o = resolveOptions(
      {},
      JSON.stringify({
        gpuz: {
          overrides: { a: { name: 42, disabled: "yes", limit: { context: 4096 } } },
          aliases: { good: "x", bad: { model: 42 } },
          sse: true,
        },
      }),
    );
    expect(o.gpuz!.sse).toBe(true);
    expect(o.gpuz!.overrides).toEqual({ a: { limit: { context: 4096 } } });
    expect(o.gpuz!.aliases).toEqual({ good: "x" });
  });

  it("a malformed JSONC file throws so the caller can re-resolve without it", () => {
    expect(() => resolveOptions({}, "{ not json")).toThrow();
    expect(() => resolveOptions({}, "[1,2,3]")).toThrow();
    try {
      resolveOptions({ gpuz: { sse: false } }, "{ broken");
      expect.unreachable("malformed file must throw");
    } catch {
      // expected
    }
    expect(resolveOptions({ gpuz: { sse: false } }, null).gpuz!.sse).toBe(false);
  });
});

describe("resolveOptions: per-provider leaf merges (defaults/overrides/aliases)", () => {
  it("defaults merge per leaf (built-in ▸ file ▸ ctx)", () => {
    const o = resolveOptions(
      { gpuz: { defaults: { limit: { context: 123 } } } },
      MAP_FILE,
    );
    expect(o.gpuz!.defaults.limit.context).toBe(123); // ctx
    expect(o.gpuz!.defaults.limit.output).toBe(BUILTIN_PROVIDER_OPTIONS.defaults.limit.output);
    expect(o.gpuz!.defaults.capabilities.input).toEqual(["text", "image"]); // file
    expect(o.gpuz!.defaults.capabilities.tools).toBe(true); // built-in
  });

  it("overrides merge per id, then per field (ctx ▸ file)", () => {
    const o = resolveOptions(
      {
        gpuz: {
          overrides: {
            "qwen-a": { limit: { output: 2048 } },
            "qwen-c": { name: "C" },
          },
        },
      },
      MAP_FILE,
    );
    expect(o.gpuz!.overrides).toEqual({
      "qwen-a": { name: "Qwen A", limit: { context: 4096, output: 2048 } },
      "qwen-b": { disabled: true },
      "qwen-c": { name: "C" },
    });
  });

  it("aliases: ctx wins per key; object form validated", () => {
    const o = resolveOptions(
      { gpuz: { aliases: { fast: "qwen-z", extra: { model: "qwen-a", name: "E" } } } },
      MAP_FILE,
    );
    expect(o.gpuz!.aliases).toEqual({
      fast: "qwen-z",
      extra: { model: "qwen-a", name: "E" },
    });
  });
});

describe("resolveOptions: variantReasoningEfforts (per provider)", () => {
  it("null by default; ctx value; explicit ctx null beats file; file value", () => {
    expect(resolveOptions({ gpuz: {} }, null).gpuz!.variantReasoningEfforts).toBeNull();
    expect(resolveOptions({ gpuz: { variantReasoningEfforts: ["low"] } }, null).gpuz!.variantReasoningEfforts).toEqual(["low"]);
    expect(
      resolveOptions(
        { gpuz: { variantReasoningEfforts: null } },
        JSON.stringify({ gpuz: { variantReasoningEfforts: ["x"] } }),
      ).gpuz!.variantReasoningEfforts,
    ).toBeNull();
    expect(
      resolveOptions({}, JSON.stringify({ gpuz: { variantReasoningEfforts: ["x", "y"] } })).gpuz!
        .variantReasoningEfforts,
    ).toEqual(["x", "y"]);
  });
});

describe("resolveOptions: engine (per provider)", () => {
  it("defaults to auto; reads ctx or file; ctx wins per key", () => {
    expect(resolveOptions({ gpuz: {} }, null).gpuz!.engine).toBe("auto");
    expect(resolveOptions({ gpuz: { engine: "basalt" } }, null).gpuz!.engine).toBe("basalt");
    expect(resolveOptions({}, JSON.stringify({ gpuz: { engine: "llamacpp" } })).gpuz!.engine).toBe("llamacpp");
    expect(
      resolveOptions({ gpuz: { engine: "basalt" } }, JSON.stringify({ gpuz: { engine: "llamacpp" } })).gpuz!
        .engine,
    ).toBe("basalt");
  });

  it("invalid values fall back to the next valid source, then auto", () => {
    expect(
      resolveOptions({ gpuz: { engine: "nope" } }, JSON.stringify({ gpuz: { engine: "basalt" } })).gpuz!
        .engine,
    ).toBe("basalt");
    expect(resolveOptions({ gpuz: { engine: "nope" } }, JSON.stringify({ gpuz: { engine: 42 } })).gpuz!.engine).toBe(
      "auto",
    );
  });
});

describe("resolveOptions: excludeModels (per provider; regex source, null disables)", () => {
  it("the built-in default applies", () => {
    expect(resolveOptions({ gpuz: {} }, null).gpuz!.excludeModels).toBe("^models--");
  });

  it("ctx ▸ file precedence; explicit null from either source disables", () => {
    expect(
      resolveOptions({ gpuz: { excludeModels: "^a" } }, JSON.stringify({ gpuz: { excludeModels: "^b" } })).gpuz!
        .excludeModels,
    ).toBe("^a");
    expect(resolveOptions({}, JSON.stringify({ gpuz: { excludeModels: "^b" } })).gpuz!.excludeModels).toBe("^b");
    expect(
      resolveOptions({ gpuz: { excludeModels: null } }, JSON.stringify({ gpuz: { excludeModels: "^b" } })).gpuz!
        .excludeModels,
    ).toBeNull();
    expect(resolveOptions({}, JSON.stringify({ gpuz: { excludeModels: null } })).gpuz!.excludeModels).toBeNull();
  });

  it("an invalid value falls back like any other", () => {
    expect(
      resolveOptions({ gpuz: { excludeModels: "[" } }, JSON.stringify({ gpuz: { excludeModels: "^ok" } })).gpuz!
        .excludeModels,
    ).toBe("^ok");
    expect(
      resolveOptions({ gpuz: { excludeModels: "(" } }, JSON.stringify({ gpuz: { excludeModels: "(" } })).gpuz!
        .excludeModels,
    ).toBe("^models--");
    expect(
      resolveOptions({ gpuz: { excludeModels: 42 } }, JSON.stringify({ gpuz: { excludeModels: {} } })).gpuz!
        .excludeModels,
    ).toBe("^models--");
  });
});

describe("built-ins", () => {
  it("carry the documented defaults", () => {
    expect(BUILTIN_PROVIDER_OPTIONS).toMatchObject({
      url: null,
      engine: "auto",
      headers: {},
      modelsPath: "/models",
      propsPath: "/props",
      includeUnloaded: true,
      disableUnloaded: false,
      excludeModels: "^models--",
      refreshMs: 30000,
      sse: true,
      timeoutMs: 5000,
      autoVariants: true,
      variantReasoningEfforts: null,
      noThinkVariant: true,
      propsForUnloaded: "never",
      propsCache: true,
    });
  });

  it("satisfy the ProviderOptions interface (type-level)", () => {
    const p: ProviderOptions = BUILTIN_PROVIDER_OPTIONS;
    expect(p.url).toBeNull();
  });
});
