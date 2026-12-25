/**
 * Engine registry: resolution, detection, and profile lookup.
 */

import { basaltEngine } from "./basalt.js";
import { llamacppEngine } from "./llamacpp.js";
import type { EngineKind, EngineOption, EngineProfile } from "./types.js";

export type { EngineKind, EngineOption, EngineProfile } from "./types.js";

const ENGINES: Record<EngineKind, EngineProfile> = {
  llamacpp: llamacppEngine,
  basalt: basaltEngine,
};

export const ENGINE_KINDS: readonly EngineKind[] = ["llamacpp", "basalt"];

export function getEngine(kind: EngineKind): EngineProfile {
  return ENGINES[kind];
}

/**
 * Resolve the engine for one `/models` response: an explicit option wins;
 * otherwise inspect the rows for engine markers, falling back to llama.cpp
 * when no row carries a marker (including an empty list).
 */
export function resolveEngine(
  option: EngineOption,
  rows: readonly Record<string, unknown>[],
): EngineKind {
  if (option !== "auto") return option;
  for (const row of rows) {
    if (basaltEngine.detect(row)) return "basalt";
    if (llamacppEngine.detect(row)) return "llamacpp";
  }
  return "llamacpp";
}
