/**
 * llama.cpp engine profile: router / plain `llama-server` service surface.
 */

import type { ModelEntry } from "../discover.js";
import type { ModelProps } from "../props.js";
import type { EngineProfile, ModelRowExtras, VariantSource } from "./types.js";

export const llamacppEngine: EngineProfile = {
  kind: "llamacpp",
  supportsSse: true,

  detect(row: Record<string, unknown>): boolean {
    return row["owned_by"] === "llamacpp";
  },

  // The common parser already reads every llama.cpp field the mapping uses.
  parseRowExtras(): ModelRowExtras {
    return {};
  },

  isRunning(entry: ModelEntry): boolean {
    if (!entry.status) return true;
    return entry.status.value === "loaded" || entry.status.value === "sleeping";
  },

  isUnloaded(entry: ModelEntry): boolean {
    return entry.status?.value === "unloaded";
  },

  propsCall(
    entry: ModelEntry,
    opts: { propsForUnloaded: "never" | "autoload" },
  ): { autoload: boolean } | null {
    if (!entry.status) return { autoload: false };
    const value = entry.status.value;
    if (value === "loaded" || value === "sleeping") return { autoload: false };
    if (value === "unloaded" && opts.propsForUnloaded === "autoload") return { autoload: true };
    return null;
  },

  variantSource(_entry: ModelEntry, props: ModelProps | null): VariantSource | null {
    if (!props) return null;
    return {
      effortLevels: props.caps.supports_reasoning_effort ? props.effortLevels : [],
      supportsOff: props.hasEnableThinking,
    };
  },
};
