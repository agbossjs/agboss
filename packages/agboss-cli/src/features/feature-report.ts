import { diffFeatures, type FeatureChanges } from "@agboss/core";
import { present } from "../analysis/present.js";
import type { FeatureVersions } from "./feature-versions.js";

/** What `agboss features diff` tells: the changes of a tree against a ref, their places and what could not be read. */
export interface FeatureDiff extends FeatureChanges {
  readonly ref: string;
  readonly unchanged: number;
  readonly problems: FeatureVersions["problems"];
}

const hashesOf = (versions: FeatureVersions): Record<string, string> =>
  Object.fromEntries([...versions.versions].map(([id, one]) => [id, one.hash]));

/** The diff of the working tree (`after`) against a ref (`before`). */
export function featureDiffOf(
  ref: string,
  before: FeatureVersions,
  after: FeatureVersions,
): FeatureDiff {
  const changes = diffFeatures(hashesOf(before), hashesOf(after));
  const unchanged = after.versions.size - changes.added.length - changes.changed.length;
  return { ref, ...changes, unchanged, problems: [...before.problems, ...after.problems] };
}

/** The lines a person reads: `+` added, `-` removed, `~` changed, each with its file, and the totals. */
export function featureDiffLines(
  diff: FeatureDiff,
  before: FeatureVersions,
  after: FeatureVersions,
): string[] {
  // an id the diff names is in the tree it is looked up in: added and changed in `after`, removed in `before`
  const where = (at: FeatureVersions, id: string): string => {
    const { file, line } = present(at.versions.get(id));
    return `  (${file}:${String(line)})`;
  };
  return [
    ...diff.added.map((id) => `+ ${id}${where(after, id)}`),
    ...diff.removed.map((id) => `- ${id}${where(before, id)}`),
    ...diff.changed.map((id) => `~ ${id}${where(after, id)}`),
    `${diff.ref}: ${String(diff.added.length)} added, ${String(diff.removed.length)} removed, ${String(diff.changed.length)} changed, ${String(diff.unchanged)} unchanged`,
  ];
}
