import { InMemoryChildExecutionQueueRepository } from "../../infrastructure/in-memory-child-execution-queue.repository.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { targetOf } from "../store-call-bound.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { startTargetWorker } from "./child-target-worker.js";
import { startChildWorkers, type ChildWorkerParts, type ChildWorkers } from "./child-workers.js";

/**
 * The virtual worker of an eval attempt (#884, #1453 decisions 54 and 61): the attempt is one instance with
 * in-memory stores, and no other process to claim what a workflow queues for "another worker". So a
 * second worker, with an instance id of its own, lives inside it — over the attempt's child queue
 * (`parts.queue` is a view of it that claims as the virtual instance, so an `OtherWorker` child is not its
 * launcher's) — and claims both kinds: what the general claim finds (`AnyWorker` and `OtherWorker`) and
 * the `IsolatedWorker` children no process is forked for: it runs each by id, as an isolated fork would
 * (`startTargetWorker`), in this process at the cost of none. It stops with the attempt: `stop()`
 * ends the claims and awaits the children it was running.
 */

/** How many isolated children one look takes. */
const LOOK_LIMIT = 50;

/** The instance id the virtual worker claims as: never the attempt's own, so an `OtherWorker` child is not its launcher's. */
export const VIRTUAL_INSTANCE_ID = "eval-virtual-worker";

export function startVirtualWorker(base: ChildWorkerParts): ChildWorkers {
  const memory = targetOf(base.queue);
  // an attempt's stores are in memory; any other queue has real workers of its own
  if (!(memory instanceof InMemoryChildExecutionQueueRepository))
    return { stop: () => Promise.resolve() };
  // no step slots of its own to count: the attempt's are its instance's, and a worker that waits on its parent's would deadlock
  const parts = { ...base, queue: memory.asWorker(VIRTUAL_INSTANCE_ID), capacity: undefined };
  const general = startChildWorkers(parts);
  const running = new Map<string, ChildWorkers>();
  let isStopped = false;

  const startIsolated = (tenantId: string, executionId: string): void => {
    const key = treeKeyOf(tenantId, executionId);
    if (running.has(key)) return;
    running.set(
      key,
      startTargetWorker(parts, {
        tenantId,
        executionId,
        // a child queued again (its lease was another worker's) is looked for again
        onEnded: () => {
          running.delete(key);
        },
      }),
    );
  };

  const look = async (): Promise<void> => {
    if (isStopped) return;
    const rows = await parts.queue
      .findQueuedIsolatedWorkerChildren(LOOK_LIMIT)
      .catch((error: unknown) => {
        parts.log.warn(
          "child-queue.failed",
          `the child queue could not be read: ${String(error)}`,
          {},
        );
        return [];
      });
    for (const row of rows) startIsolated(row.tenantId, row.executionId);
  };

  const unsubscribe = remoteChildSignals.onQueued(() => void look());
  void look();
  return {
    stop: async () => {
      isStopped = true;
      unsubscribe();
      await general.stop();
      await Promise.allSettled([...running.values()].map((one) => one.stop()));
    },
  };
}
