import type { ComponentModelOverride } from "../models/model-cascade.js";
import type { LoadedProfile } from "./config-files.js";

/** The shelves of components whose model a profile changes, and the use-key prefix of each. */
const MODEL_SHELF_PREFIX = {
  judges: "judges",
  arbiters: "arbiters",
  guardrails: "guardrails",
  piiPolicies: "pii",
  channelInterpreters: "channelInterpreters",
  ragRerankers: "ragRerankers",
  fileTranscribers: "fileTranscribers",
  fileMaskers: "fileMaskers",
} as const;

/** The models of every shelf as overrides by use key, later profiles winning per field. */
export function componentModelsOf(
  layers: readonly LoadedProfile[],
): Readonly<Record<string, ComponentModelOverride>> {
  const found: Record<string, ComponentModelOverride> = {};
  for (const layer of layers) {
    for (const [shelf, prefix] of Object.entries(MODEL_SHELF_PREFIX)) {
      const entries: Readonly<Record<string, ComponentModelOverride>> =
        layer.spec[shelf as keyof typeof MODEL_SHELF_PREFIX] ?? {};
      for (const [name, one] of Object.entries(entries))
        found[`${prefix}.${name}`] = { ...found[`${prefix}.${name}`], ...one };
    }
  }
  return found;
}
