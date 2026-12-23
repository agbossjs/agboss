import { checkThreadOwner } from "./thread.js";
import type { NewTurn, Turn, TurnStore } from "../turns/index.js";

/** Where a run writes its first record: its workflow, its owner, whether it minted the thread, and whether it was stopped. */
export interface FirstWrite {
  readonly workflow: string;
  readonly ownerId: string | undefined;
  /** The thread was minted for this run (no caller knows its id, and no owner has it). */
  readonly isNewThread: boolean;
  readonly signal: AbortSignal | undefined;
}

/**
 * The first record of a run on its thread (review 0.1.4, C3). Between the run's thread and its `running` record nothing of the
 * run exists for the idle sweep to see — no queue row, no record — so a look in that gap, of any length, removes the thread
 * (or leaves its owner's tombstone) and the write is refused. The thread is made again and the record written once more —
 * but only where the look is the one thing that can have taken it:
 * - the thread of this run's own minting (nobody else holds its id), or its owner's tombstone: a thread that is gone with
 *   an owner or a caller's id might as well be erased, and stays gone (the refusal is the caller's);
 * - never for a run that was stopped meanwhile;
 * - the owner is checked again after the thread was made (another owner may have taken the id since), before anything is written.
 * A refusal for any other reason is rethrown as it came.
 */
export async function appendedOnThread(
  turns: Pick<TurnStore, "append" | "createThread" | "threadOwner">,
  turn: NewTurn,
  site: FirstWrite,
): Promise<Turn> {
  try {
    return await turns.append(turn);
  } catch (error) {
    const { workflow, isNewThread, signal } = site;
    const { tenantId, threadId } = turn;
    const thread = await turns.threadOwner(workflow, tenantId, threadId);
    const ownerId = isNewThread ? undefined : site.ownerId;
    const isTombstone = thread?.isSwept === true && thread.owner === ownerId;
    const isMinted = thread === undefined && isNewThread;
    if (signal?.aborted === true || !(isTombstone || isMinted)) throw error;
    await turns.createThread({ workflow, tenantId, threadId, ownerId });
    await checkThreadOwner(turns, workflow, { tenantId, threadId, ownerId });
    return turns.append(turn);
  }
}
