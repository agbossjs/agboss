import { versionOf } from "../../turns/versions.js";
import type { DecisionQuestion } from "../decisions.js";

/**
 * The version of a decision feature (#1703): a content hash of what the model is asked — the id, the
 * kind, the instructions and the criteria (a choice's options, a score's levels, a boolean's two
 * meanings). A feature's group and tags are not in it: sorting features into other groups changes no
 * answer, so it marks no recording stale. Renaming an id is a new feature (its old hash is gone).
 */
export const featureHashOf = (id: string, question: DecisionQuestion): string =>
  versionOf({ id, ...question });

/** The hash of each feature of a set, by id. */
export type FeatureHashes = Readonly<Record<string, string>>;

/** Every feature's hash, by id. */
export const featureHashesOf = (
  questions: Readonly<Record<string, DecisionQuestion | undefined>>,
): FeatureHashes =>
  Object.fromEntries(
    Object.entries(questions).flatMap(([id, question]) =>
      question === undefined ? [] : [[id, featureHashOf(id, question)]],
    ),
  );

/** The version of a set: the hash of its members' hashes, whatever order they were declared in. */
export const setHashOf = (hashes: FeatureHashes): string =>
  versionOf(Object.entries(hashes).sort(([left], [right]) => (left < right ? -1 : 1)));

/** How one feature differs between two versions of a catalog. */
export interface FeatureChanges {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

/** The features added, removed and changed from `before` to `after` (a renamed id is one removed and one added). */
export function diffFeatures(before: FeatureHashes, after: FeatureHashes): FeatureChanges {
  const ids = (hashes: FeatureHashes): string[] => Object.keys(hashes).sort();
  return {
    added: ids(after).filter((id) => !Object.hasOwn(before, id)),
    removed: ids(before).filter((id) => !Object.hasOwn(after, id)),
    changed: ids(after).filter((id) => Object.hasOwn(before, id) && before[id] !== after[id]),
  };
}
