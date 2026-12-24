import type { CompensationEntry } from "../../flow/compensation.js";
import {
  COMPENSATIONS,
  entriesInCheckpoint,
} from "../../flow/runtime/compensation/checkpoint-entries.js";
import { holderOf } from "../../flow/runtime/compensation/held-entries.js";
import { runConfig } from "../../run/paused.js";
import type { AppDeps } from "../app-deps.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";

/** The task the writes are kept under: no node's, so no pass ever takes them for a step's result. */
const HELD_UNDO_TASK = "agboss-held-undo";

/**
 * The undoable actions of a pass that ends held, kept in the tree's checkpoint (#1763). A step a cancel aborted is not
 * checkpointed, so its action is known to this instance's registry only, which goes with the pass: the undo a lift or a
 * second cancel finishes — here or on another instance — would not know there is something to undo. Written as pending
 * writes of the newest checkpoint of the execution that holds each entry, sealed as every checkpoint value; an entry that
 * is there as it stands is not written again. Made before the hold is raised, which fences the lease.
 */
export async function keptEntries(deps: AppDeps, state: TreeState): Promise<void> {
  const mirrored = deps.compensation?.registry.entriesOf(treeOf(state), () => true) ?? [];
  const saver = deps.pause?.checkpointer;
  if (mirrored.length === 0 || saver === undefined) return;
  const config = runConfig(state.runId, state.tenantId);
  for (const { executionId, entries, at } of await entriesInCheckpoint(
    saver,
    config,
    state.runId,
  )) {
    const stored = new Map(entries.map((entry) => [entry.key, entry.status]));
    const isMissing = (entry: CompensationEntry): boolean =>
      holderOf(entry) === executionId && stored.get(entry.key) !== entry.status;
    const missing = mirrored.filter(isMissing);
    if (missing.length > 0) await saver.putWrites(at, [[COMPENSATIONS, missing]], HELD_UNDO_TASK);
  }
}
