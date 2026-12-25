import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { CompensationEntry } from "../../compensation.js";
import { compensationKeyOf } from "../../context/idempotency.js";
import type { MixedEffects } from "./foreign-effects.js";
import { isMixedEntry, type MixedEntry } from "./mixed-steps.js";
import { keptMixedOf, treeValueOf } from "./mixed-kept.js";
import type { CompensationParts } from "./registry.js";

/**
 * The steps whose undo was left to a person (#1621), remembered under a reserved key of the tree. The stores may answer otherwise
 * later — the execution that relied on the effect ends with the tree — but the person has undone it by hand by then.
 */

const leftKeyOf = (entry: CompensationEntry): string =>
  `@agboss/undo-left/${compensationKeyOf(entry.key)}`;

/** Where the memory is: none without the tree's store (a unit runner). */
export interface LeftSite {
  readonly tree: ExecutionTree;
  readonly parts?: Pick<CompensationParts, "trees"> | undefined;
}

/** The entry when its undo is left to a person, by its own effects or by an earlier try. */
export async function leftEntryOf(
  { tree, parts }: LeftSite,
  entry: CompensationEntry,
): Promise<MixedEntry | undefined> {
  if (isMixedEntry(entry)) return entry;
  // only an undo that asks the stores can have been left
  if (entry.effects === undefined || parts?.trees === undefined) return undefined;
  const foreign = keptMixedOf(await parts.trees.findByIdInTree(tree, leftKeyOf(entry)));
  return foreign === undefined ? undefined : { ...entry, foreign };
}

/** Remembers that the entry's undo is left to a person; written before the tree is held. */
export async function keptAsLeft(
  { tree, parts }: LeftSite,
  entry: CompensationEntry,
  effects: MixedEffects,
): Promise<MixedEntry> {
  const foreign = keptMixedOf(effects) ?? effects;
  await parts?.trees?.saveIfAbsentInTree(tree, leftKeyOf(entry), treeValueOf(foreign));
  return { ...entry, foreign };
}
