import { CompensationEntryStatus, type CompensationEntry } from "../../flow/compensation.js";
import {
  COMPENSATIONS,
  entriesInCheckpoint,
} from "../../flow/runtime/compensation/checkpoint-entries.js";
import { holderOf } from "../../flow/runtime/compensation/held-entries.js";
import { errorRecordOf } from "../../core/error-record.js";
import { runConfig } from "../../run/paused.js";
import type { FrameLease } from "../../flow/context/frame.js";
import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { AppDeps } from "../app-deps.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";

/** The task the writes are kept under: no node's, so no pass ever takes them for a step's result. */
const HELD_UNDO_TASK = "agboss-held-undo";

/** The next of those tasks at a checkpoint: a store keeps the first write of a task, and a later hold there has its own. */
async function nextTaskAt(saver: BaseCheckpointSaver, at: RunnableConfig): Promise<string> {
  const writes = (await saver.getTuple(at))?.pendingWrites ?? [];
  const kept = new Set(writes.map(([task]) => task).filter((id) => id.startsWith(HELD_UNDO_TASK)));
  // of one width: a store that reads writes by their task's id reads them in the order they were made
  return `${HELD_UNDO_TASK}-${String(kept.size).padStart(6, "0")}`;
}

async function writeMissing(
  saver: BaseCheckpointSaver,
  state: TreeState,
  mirrored: readonly CompensationEntry[],
): Promise<void> {
  const config = runConfig(state.runId, state.tenantId);
  const found = await entriesInCheckpoint(saver, config, state.runId);
  for (const { executionId, entries, at } of found) {
    const stored = new Map(entries.map((entry) => [entry.key, entry.status]));
    const missing = mirrored.filter(
      (entry) => holderOf(entry) === executionId && stored.get(entry.key) !== entry.status,
    );
    if (missing.length === 0) continue;
    await saver.putWrites(at, [[COMPENSATIONS, missing]], await nextTaskAt(saver, at));
  }
}

/**
 * The undoable actions this instance knows of a tree, kept in its checkpoint before a hold ends the instance's work on it
 * (#1763). A step a cancel aborted is not checkpointed, so its action is known to this instance's registry only, which goes
 * with the pass: the undo a lift or a second cancel finishes — here or on another instance — would not know there is
 * something to undo. Written as pending writes of the newest checkpoint of the execution that holds each entry, sealed as
 * every checkpoint value; an entry that is there as it stands is not written again. Made before the hold is raised, which
 * fences the lease. Never rejects: the tree is held whatever becomes of this, and what may stay undone is told.
 */
export async function keptEntries(
  deps: AppDeps,
  state: TreeState,
  /** The lease to write under, when `deps` are not its pass's own. */
  lease?: Pick<FrameLease, "renewNow">,
): Promise<void> {
  const mirrored = deps.compensation?.registry.entriesOf(treeOf(state), () => true) ?? [];
  const saver = deps.pause?.checkpointer;
  if (mirrored.length === 0 || saver === undefined) return;
  try {
    await lease?.renewNow();
    await writeMissing(saver, state, mirrored);
  } catch (error) {
    const open = mirrored.filter((entry) => entry.status === CompensationEntryStatus.Open);
    deps.log.error(
      "execution.undo-not-kept",
      `execution ${state.runId} is held, and its checkpoint did not take what is left to undo (${errorRecordOf(error).code ?? "no code"}): check ${open.map((entry) => entry.action).join(", ")} by hand — a step cut off by the cancel may never be undone`,
      { executionId: state.runId, tenantId: state.tenantId },
    );
  }
}
