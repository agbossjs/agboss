import type { FeatureSet } from "../llm/features/feature-set.js";
import { componentOfKey } from "./vcr-hashes.js";
import type { Interaction } from "./vcr-file.js";
import type { FeatureHashes } from "../llm/features/feature-hash.js";

/**
 * The static check of a cassette's decisions over feature sets (#1703): which features changed since
 * they were recorded, by component — what `agboss gate check` says without a test. A feature the
 * application's sets no longer have is not a change here (a renamed id is a request that no longer
 * happens: a replay says it is missing).
 */

/** What a workflow's feature sets hold: the current version of each feature by id. */
export interface FeatureSource {
  readonly featureSets?: readonly FeatureSet[] | undefined;
}

/** The component of a decision and the features of it that changed since it was recorded. */
export interface StaleFeatures {
  readonly component: string;
  readonly features: readonly string[];
}

/** The components whose recorded decisions asked a feature whose version has changed, each with its features, sorted. */
export function staleFeaturesOf(
  interactions: readonly Interaction[],
  workflows: readonly FeatureSource[],
): StaleFeatures[] {
  const current = new Map(
    workflows.flatMap((workflow) =>
      (workflow.featureSets ?? []).flatMap((set) => Object.entries(set.hashes)),
    ),
  );
  const stale = new Map<string, Set<string>>();
  for (const interaction of interactions) {
    for (const [id, hash] of Object.entries(interaction.features ?? {})) {
      const now = current.get(id);
      if (now === undefined || now === hash) continue;
      const component = interaction.component ?? componentOfKey(interaction.key);
      stale.set(component, (stale.get(component) ?? new Set()).add(id));
    }
  }
  return [...stale].map(([component, ids]) => ({ component, features: [...ids].sort() }));
}

/**
 * The features a decision over `features` asked that a recorded decision of the same caller asked in
 * another version, when no recording answers this very request: a call over other features, or over
 * unchanged ones, finds none (it is only missing).
 */
export function changedFeaturesOf(
  interactions: readonly Interaction[],
  key: string,
  request: string,
  features: FeatureHashes,
): string[] {
  const recorded = interactions.filter((one) => one.kind === "decide" && one.key === key);
  if (recorded.some((one) => one.request === request)) return [];
  const changed = recorded.flatMap((one) =>
    Object.entries(one.features ?? {})
      .filter(([id, hash]) => Object.hasOwn(features, id) && features[id] !== hash)
      .map(([id]) => id),
  );
  return [...new Set(changed)].sort();
}
