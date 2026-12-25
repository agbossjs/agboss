import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { orReleased } from "../lease-guard.js";
import { isSameRunningClaim } from "./child-registry.js";
import { reclaimedLease } from "./child-takeover.js";
import type { ChildWorkerParts, ChildWorkers } from "./child-workers.js";
import { requeuedClaim } from "./look-pacing.js";
import { inNobodysCall } from "./nobodys-call.js";

/**
 * Puts a child back in the queue once its worker's lease ran out: this process waits for it and runs none. The row goes back while the
 * lease is held, and only while it is still that worker's claim (#520): a worker that had claimed the child and was only slow to take its
 * lease finds its claim over, and never runs a child that is queued. Then the lease is given back. A process that dies on the way leaves
 * a lease that runs out: the child is claimed after that, or put back by whoever waits for it next.
 */
export async function returnedChild(
  parts: ChildWorkerParts,
  row: QueuedChildExecution,
): Promise<void> {
  const current = await parts.queue.findByTenantIdAndExecutionId(row.tenantId, row.executionId);
  if (!isSameRunningClaim(current, row)) return;
  // the take writes down what the dead worker had under way (#1850), counts takeovers (#1878), and skips a still tree (#1763, #1859, #1892)
  const lease = await reclaimedLease(parts, current);
  if (lease === undefined) return;
  const isQueued = await orReleased(lease, () => requeuedClaim(parts, current));
  await lease.release();
  // a worker of this very process looks at once, the others when their store or their sweep tells them
  if (isQueued) remoteChildSignals.queued();
}

/**
 * The lost children of an instance that waits for children and runs none (`ExecutionRole.Api`). Only the process of a waiting parent is
 * told that a child runs, so it alone sees that the child's worker is gone: it puts the child back for a worker, and claims nothing.
 */
class Returns implements ChildWorkers {
  /** The children looked at now, by tree key: a parent that looks again meanwhile starts no second look. */
  readonly #underWay = new Map<string, Promise<void>>();
  readonly #unsubscribe: () => void;

  constructor(private readonly parts: ChildWorkerParts) {
    this.#unsubscribe = remoteChildSignals.onRunning(
      inNobodysCall((row: QueuedChildExecution) => {
        this.#look(row);
      }),
    );
  }

  async stop(): Promise<void> {
    this.#unsubscribe();
    await Promise.all(this.#underWay.values());
  }

  #look(row: QueuedChildExecution): void {
    const { tenantId, executionId } = row;
    const key = treeKeyOf(tenantId, executionId);
    // a worker of this process that takes the child's first lease right now is not lost
    if (this.#underWay.has(key) || remoteChildSignals.isClaiming(key)) return;
    const look = returnedChild(this.parts, row)
      .catch((error: unknown) => {
        // no caller hears a store that fails: the parent's next look asks again
        const text = `the running child ${executionId} could not be put back: ${String(error)}`;
        this.parts.log.warn("child-queue.failed", text, { executionId, tenantId });
      })
      .finally(() => this.#underWay.delete(key));
    this.#underWay.set(key, look);
  }
}

export const startChildReturns = (parts: ChildWorkerParts): ChildWorkers => new Returns(parts);
