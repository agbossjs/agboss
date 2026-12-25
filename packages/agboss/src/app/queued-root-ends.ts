import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { rootRecordOf } from "./ended-tree.js";
import { claimParked } from "./parked-roots.js";
import type { QueuedRootEnd, QueuedRootParts } from "./run-queued-root.js";
import type { TreeState } from "./tree-move-types.js";
import { queuedAgain } from "./unbegun-root.js";

/** The ends of a claimed row whose root this worker did not run, split from `run-queued-root.ts`: paused, or moved by another. */

/**
 * The end for a root whose tree is paused (#1890), under its lease: its record `queued` again, its row given up, nothing left for this
 * worker; when a store fails at either, tried again: a paused root never ends for it.
 */
export async function parkedEnd(
  { deps, cancel }: QueuedRootParts,
  state: TreeState,
  row: QueuedRootExecution,
): Promise<QueuedRootEnd | undefined> {
  try {
    await queuedAgain(deps, state);
  } catch {
    // whatever the store said: a paused root did not fail, its row is claimed again and finds the pause
    return { kind: "unstarted" };
  }
  return (await claimParked(cancel, row)) ? undefined : { kind: "unstarted" };
}

/** The row's end for a record that is not `queued` any more: what another path made of it. */
export async function endOfMoved(
  parts: Pick<QueuedRootParts, "deps">,
  state: TreeState,
): Promise<QueuedRootEnd | undefined> {
  const status = (await rootRecordOf(parts.deps, state))?.status;
  const ended = Object.values(ExecutionRecordStatus).find((known) => known === status);
  // running or paused: another holder moves it, the recovery sweep continues it — the row is not this worker's to end
  const { Running, Paused, Queued } = ExecutionRecordStatus;
  if (ended === undefined || [Running, Paused, Queued].includes(ended)) return undefined;
  return { kind: "ended", status: ended };
}
