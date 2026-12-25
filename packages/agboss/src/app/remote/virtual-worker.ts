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

/** The isolated children the virtual worker runs, each by its id. */
class IsolatedRuns {
  readonly #running = new Map<string, ChildWorkers>();
  #isStopped = false;
  /** A look found a child whose claim is still under way: a place freed meanwhile may be too late for that claim (#1616). */
  #isMissed = false;

  constructor(private readonly parts: ChildWorkerParts) {}

  readonly look = async (): Promise<void> => {
    if (this.#isStopped) return;
    const { queue, fairness, log } = this.parts;
    const rows = await queue
      .findQueuedIsolatedWorkerChildren(
        LOOK_LIMIT,
        undefined,
        fairness?.isSplitCounted === true ? await fairness.claimFor("child") : fairness?.claim(),
      )
      .catch((error: unknown) => {
        log.warn("child-queue.failed", `the child queue could not be read: ${String(error)}`, {});
        return [];
      });
    for (const row of rows) this.#start(row.tenantId, row.executionId);
  };

  async stop(): Promise<void> {
    this.#isStopped = true;
    await Promise.allSettled([...this.#running.values()].map((one) => one.stop()));
  }

  #start(tenantId: string, executionId: string): void {
    const key = treeKeyOf(tenantId, executionId);
    if (this.#running.has(key)) {
      this.#isMissed = true;
      return;
    }
    // a child queued again (its lease was another worker's) is looked for again
    const onEnded = (): void => {
      this.#running.delete(key);
      if (!this.#isMissed) return;
      this.#isMissed = false;
      void this.look();
    };
    this.#running.set(key, startTargetWorker(this.parts, { tenantId, executionId, onEnded }));
  }
}

export function startVirtualWorker(base: ChildWorkerParts): ChildWorkers {
  const memory = targetOf(base.queue);
  // an attempt's stores are in memory; any other queue has real workers of its own
  if (!(memory instanceof InMemoryChildExecutionQueueRepository))
    return { stop: () => Promise.resolve() };
  // no step slots of its own to count: the attempt's are its instance's, and a worker that waits on its parent's would deadlock
  const parts = { ...base, queue: memory.asWorker(VIRTUAL_INSTANCE_ID), capacity: undefined };
  const general = startChildWorkers(parts);
  const isolated = new IsolatedRuns(parts);
  const onQueued = (): void => void isolated.look();
  const offQueued = remoteChildSignals.onQueued(onQueued);
  // a child its tenant's cap held (#1616): no sweep looks for it
  const offPlaces = parts.fairness?.whenPlaceFreed(onQueued);
  onQueued();
  return {
    stop: async () => {
      offQueued();
      offPlaces?.();
      await Promise.all([general.stop(), isolated.stop()]);
    },
  };
}
