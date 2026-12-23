import type { NewTurn, Turn, TurnStore } from "../turns/index.js";

/**
 * The first record of a run on its thread (review 0.1.4, C3). Between the run's thread and its `running` record nothing of the
 * run exists for the idle sweep to see — no queue row, no record — so a look in that gap, of any length, removes the thread
 * (or leaves its tombstone) and the write is refused. The thread is then made again for the run's owner and the record
 * written once more: the run is never lost to a look, and no Turn is left without its thread. A refusal for any other reason
 * is the caller's.
 */
export async function appendedOnThread(
  turns: Pick<TurnStore, "append" | "createThread" | "threadOwner">,
  turn: NewTurn,
  site: { readonly workflow: string; readonly ownerId: string | undefined },
): Promise<Turn> {
  try {
    return await turns.append(turn);
  } catch (error) {
    const { workflow, ownerId } = site;
    const { tenantId, threadId } = turn;
    const thread = await turns.threadOwner(workflow, tenantId, threadId);
    if (thread !== undefined && thread.isSwept !== true) throw error;
    await turns.createThread({ workflow, tenantId, threadId, ownerId });
    return turns.append(turn);
  }
}
