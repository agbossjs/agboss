import { ConfigError } from "../core/error-families/config-errors.js";
import { FeatureSet } from "../llm/features/feature-set.js";
import { workflowDeclarationOf } from "./module.js";
import type { Class } from "./injection.js";

/**
 * The feature sets of a workflow (`@Workflow({ features })`, #1703), checked at assembly: each is a
 * `defineFeatures` set (a value, never a plain object), and no id is in two of them. A set listed twice is
 * one set.
 */
export function featureSetsOf(workflow: Class): readonly FeatureSet[] {
  const { options } = workflowDeclarationOf(workflow);
  const listed = options.features ?? [];
  const sets = [...new Set<unknown>(listed)];
  const owner = new Map<string, number>();
  sets.forEach((set, at) => {
    if (!(set instanceof FeatureSet)) {
      throw new ConfigError.Component({
        message: `[feature-set.not-a-set] ${options.name}: features[${String(at)}] is not a FeatureSet — build it with defineFeatures({ features })`,
      });
    }
    for (const id of set.ids) {
      if (owner.has(id)) {
        throw new ConfigError.Component({
          message: `[feature-set.duplicate-id] ${options.name}: feature "${id}" is in two of its feature sets (features[${String(owner.get(id))}] and features[${String(at)}]) — an id names one feature`,
        });
      }
      owner.set(id, at);
    }
  });
  return sets.filter((set): set is FeatureSet => set instanceof FeatureSet);
}

/** What a workflow's assembly keeps of its feature sets: none, none kept (its hashes stay as they were). */
export const featureSetPartsOf = (
  workflow: Class,
): { readonly featureSets?: readonly FeatureSet[] } => {
  const featureSets = featureSetsOf(workflow);
  return featureSets.length === 0 ? {} : { featureSets };
};
