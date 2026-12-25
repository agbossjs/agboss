import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { CompensationEntry } from "../../compensation.js";
import type { FrameSpec } from "../../context/frame.js";
import { assertNoneMixed } from "./mixed-steps.js";
import type { CompensationParts } from "./registry.js";
import type { UndoChoice } from "./undo-choice.js";
import { markedAsLeft } from "./undo-verdict.js";

/** Where a visit of an undo action is held. */
export interface PersonSite {
  readonly frame: FrameSpec;
  readonly tree: ExecutionTree;
  readonly parts: CompensationParts | undefined;
  readonly all: readonly CompensationEntry[];
}

/**
 * Holds the tree for a visit of an undo action that would undo another's work with its own (#1621): each entry's own effects are
 * marked first, by the entry they are of. Returns once a person has lifted the hold: they have undone the own ones by hand then.
 */
export async function heldForPerson(
  { about, entries, notOwn }: UndoChoice,
  { frame, tree, parts, all }: PersonSite,
): Promise<void> {
  if (notOwn === undefined) return;
  const stores = parts?.effects;
  for (const entry of entries)
    if (stores !== undefined && entry.effects !== undefined && entry.undoSkipped === undefined)
      await markedAsLeft({ stores, frame, entry, entries: all }, entry.effects);
  await assertNoneMixed({ tree, parts }, [{ ...about, foreign: notOwn }]);
}
