import { ConfigError } from "../core/error-families/config-errors.js";
import { FeatureSet } from "../llm/features/feature-set.js";
import type { WorkflowMeta } from "./meta-types.js";

const isFeatureSet = (value: unknown): value is FeatureSet => value instanceof FeatureSet;

/**
 * The feature sets of a workflow (`@Workflow({ features })`, #1703), checked at assembly: each is a
 * `defineFeatures` set (a value, never a plain object), and no id is in two of them. A set listed twice is
 * one set.
 */
export function featureSetsOf(
  workflow: Pick<WorkflowMeta, "name" | "features">,
): readonly FeatureSet[] {
  const sets = [...new Set<unknown>(workflow.features ?? [])];
  const owner = new Map<string, number>();
  const checked: FeatureSet[] = [];
  sets.forEach((set, at) => {
    if (!isFeatureSet(set)) {
      throw new ConfigError.Component({
        message: `[feature-set.not-a-set] ${workflow.name}: features[${String(at)}] is not a FeatureSet — build it with defineFeatures({ features })`,
      });
    }
    for (const id of set.ids) {
      const first = owner.get(id);
      if (first !== undefined) {
        throw new ConfigError.Component({
          message: `[feature-set.duplicate-id] ${workflow.name}: feature "${id}" is in two of its feature sets (features[${String(first)}] and features[${String(at)}]) — an id names one feature`,
        });
      }
      owner.set(id, at);
    }
    checked.push(set);
  });
  return checked;
}

/** What a workflow's assembly keeps of its feature sets: none, none kept (its hashes stay as they were). */
export const featureSetPartsOf = (
  workflow: Pick<WorkflowMeta, "name" | "features">,
): { readonly featureSets?: readonly FeatureSet[] } => {
  const featureSets = featureSetsOf(workflow);
  return featureSets.length === 0 ? {} : { featureSets };
};
