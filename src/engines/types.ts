/**
 * Engine adapter types. Each supported backend service (llama.cpp, Basalt,
 * or a future engine) supplies one profile that owns the differences at the
 * parse and derivation boundaries: how the model list marks the engine,
 * which list fields are retained, status semantics, props eligibility, and
 * how reasoning-effort variants are sourced.
 */

import type { ModelEntry } from "../discover.js";
import type { ModelProps } from "../props.js";

export type EngineKind = "llamacpp" | "basalt";
export type EngineOption = "auto" | EngineKind;

/** Normalized list-level reasoning data carried on a model entry. */
export interface ReasoningInfo {
  /** Effort levels in canonical lowest-to-highest order, excluding the off tier. */
  effortLevels: string[];
  /** The list advertises a thinking-off tier (`"none"`). */
  supportsThinkingOff: boolean;
}

/** Engine-specific fields projected from one `/models` row. */
export interface ModelRowExtras {
  reasoning?: ReasoningInfo;
  asleep?: boolean;
}

/** Normalized variant-derivation input from the engine's sources. */
export interface VariantSource {
  effortLevels: readonly string[];
  supportsOff: boolean;
}

export interface PropsEligibilityOptions {
  propsForUnloaded: "never" | "autoload";
}

export interface EngineProfile {
  kind: EngineKind;
  /** Whether the service exposes the change-notification SSE stream. */
  supportsSse: boolean;
  /** Marker check on one raw `/models` row. */
  detect(row: Record<string, unknown>): boolean;
  /** Extract engine-specific fields from one raw `/models` row. */
  parseRowExtras(row: Record<string, unknown>): ModelRowExtras;
  /** Whether an entry is loaded/sleeping (no status means loaded by construction). */
  isRunning(entry: ModelEntry): boolean;
  /** Whether the unloaded-model policy (include/disable) covers this entry. */
  isUnloaded(entry: ModelEntry): boolean;
  /** Which entries get a props request this poll; null skips it. */
  propsCall(entry: ModelEntry, opts: PropsEligibilityOptions): { autoload: boolean } | null;
  /**
   * Normalized variant-derivation source for an entry, or null when the
   * engine has no source this poll (let defaults apply).
   */
  variantSource(entry: ModelEntry, props: ModelProps | null): VariantSource | null;
}
