import { newTask } from "./a2a-task-data.js";
import type { RefusedWriter } from "./erasure-late-records.js";
import { pausedRunOf } from "./paused-execution-data.js";

/** The paused run a worker rests its tree with. */
const PAUSED_RUN: RefusedWriter = {
  name: "a paused run (the pause store's save)",
  storeOf: ({ pausedExecutions }) => pausedExecutions,
  writeOf: ({ stores, subject, ledger }) => {
    const { pausedExecutions } = stores;
    if (pausedExecutions === undefined) throw new Error("the set has no pause store");
    const { tenantId, threadId, rootExecutionId } = subject;
    const paused = pausedRunOf(threadId, rootExecutionId);
    const startInput = { text: ledger.of(subject, "pausedExecutions.lateRun") };
    return Promise.resolve(() =>
      pausedExecutions.save({ ...paused, run: { ...paused.run, tenantId, startInput } }),
    );
  },
};

/** A follow-up message a server accepts for a task. */
const FOLLOW_UP: RefusedWriter = {
  name: "a follow-up message of an A2A task (saveMessageIfAbsent)",
  storeOf: ({ a2aTasks }) => a2aTasks,
  writeOf: ({ stores, subject, ledger }) => {
    const { a2aTasks } = stores;
    if (a2aTasks === undefined) throw new Error("the set has no A2A task store");
    const { endpoint, requestHash, acceptedAt } = newTask(subject.rootExecutionId);
    return Promise.resolve(() =>
      a2aTasks.saveMessageIfAbsent({
        ...{ endpoint, requestHash, savedAt: acceptedAt },
        tenantId: subject.tenantId,
        ownerId: subject.ownerId,
        messageId: ledger.of(subject, "a2aTasks.lateMessage"),
        taskId: subject.rootExecutionId,
      }),
    );
  },
};

/**
 * The writes of an erased tree outside the record store that it refuses by name (#1471): the paused run a worker rests its
 * tree with, and a follow-up message a server accepts for a task — each a new row, so nothing that is gone keeps it out.
 */
export const REFUSED_RUN_WRITERS: readonly RefusedWriter[] = [PAUSED_RUN, FOLLOW_UP];
