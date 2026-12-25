/**
 * Basalt engine profile: OpenAI-compatible service with opt-in lazy loading
 * (configured on the service, not by the plugin).
 *
 * When lazy loading is enabled, model-list rows can carry a status
 * (`loaded`, `unloaded`, `loading`, or `failed`) and the reasoning-effort
 * tiers the service supports. `/props` is a metadata-only read for loaded
 * and unloaded rows (it never starts a load); in-progress loads and failed
 * rows are skipped. There is no SSE endpoint, so polling is the sole trigger.
 */

import type { ModelEntry } from "../discover.js";
import type { EngineProfile, ModelRowExtras, ReasoningInfo, VariantSource } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Basalt reports supported efforts highest-first (for example
 * `["xhigh", "high", "low", "none"]`). Normalize to canonical
 * lowest-to-highest and separate the thinking-off `"none"` tier.
 */
function parseEfforts(value: unknown): ReasoningInfo | undefined {
  if (!Array.isArray(value)) return undefined;
  const highestFirst: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item !== "" && !highestFirst.includes(item)) {
      highestFirst.push(item);
    }
  }
  const ordered = [...highestFirst].reverse();
  const supportsThinkingOff = ordered.includes("none");
  return {
    effortLevels: ordered.filter((level) => level !== "none"),
    supportsThinkingOff,
  };
}

export const basaltEngine: EngineProfile = {
  kind: "basalt",
  supportsSse: false,

  detect(row: Record<string, unknown>): boolean {
    return row["owned_by"] === "basalt" || isRecord(row["reasoning"]);
  },

  parseRowExtras(row: Record<string, unknown>): ModelRowExtras {
    const extras: ModelRowExtras = {};
    if (typeof row["asleep"] === "boolean") extras.asleep = row["asleep"];
    const reasoning = row["reasoning"];
    if (isRecord(reasoning)) {
      const parsed = parseEfforts(reasoning["supported_efforts"]);
      if (parsed) extras.reasoning = parsed;
    }
    return extras;
  },

  isRunning(entry: ModelEntry): boolean {
    if (!entry.status) return true;
    return entry.status.value === "loaded";
  },

  isUnloaded(entry: ModelEntry): boolean {
    const value = entry.status?.value;
    return value === "unloaded" || value === "failed";
  },

  propsCall(
    entry: ModelEntry,
    _opts: { propsForUnloaded: "never" | "autoload" },
  ): { autoload: boolean } | null {
    // Missing status means loaded by construction. Unloaded props are a safe
    // metadata-only read on Basalt, so `propsForUnloaded` is not consulted.
    if (!entry.status) return { autoload: false };
    const value = entry.status.value;
    if (value === "loaded" || value === "unloaded") return { autoload: false };
    return null;
  },

  variantSource(entry: ModelEntry): VariantSource | null {
    // Basalt's tiers and off signal come only from the model list's
    // `reasoning.supported_efforts`, never from props or template text.
    if (!entry.reasoning) return null;
    return {
      effortLevels: entry.reasoning.effortLevels,
      supportsOff: entry.reasoning.supportsThinkingOff,
    };
  },
};
