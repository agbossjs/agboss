import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { childTakeOf, isSameRunningClaim } from "./child-registry.js";
import { isRootOver } from "./child-watch.js";
import { executeClaimed } from "./claimed-child-run.js";
import type { ChildWorkerParts, ChildWorkers } from "./child-workers.js";
import { requeuedClaim, requeueIfStillClaimed } from "./look-pacing.js";

/**
 * The worker of an isolated fork (#1286b): it claims the one child the process was started for, by
 * its id (`claimIsolatedWorkerByTenantIdAndExecutionId`), runs it under its lease like any claimed
 * child, and tells `onEnded` once — when the child's pass ended (answered, failed or paused), the claim
 * found nothing (its tenant may be at its cap, #1616), or the lease was another worker's (the row is queued again). It sweeps nothing
 * and claims nothing else: a fork that dies mid-step leaves its child `Running`, and a live worker takes the lease over once it is free.
 * A child this one waits for is told of by this process alone, so when that child's worker died the fork puts it back in the queue,
 * for a worker or a supervisor to run: without it a tree of isolated children would wait for ever.
 */

/** The child a fork runs, and what it tells when it is done. */
export interface ChildWorkerTarget {
  readonly tenantId: string;
  readonly executionId: string;
  readonly onClaimed?: (instanceId: string) => void;
  readonly onEnded: () => void;
}

/** Runs the claimed child under its lease, or queues it again when that is another worker's. */
async function runClaimed(parts: ChildWorkerParts, row: QueuedChildExecution): Promise<void> {
  const { tenantId, executionId } = row;
  const take = childTakeOf(parts.queue, row, false);
  const lease = await parts.leases.tryHold({ tenantId, rootExecutionId: executionId }, take);
  if (lease === undefined) await requeueIfStillClaimed(parts.queue, row, () => undefined);
  else await executeClaimed(parts, row, lease);
}

/**
 * Puts a child back in the queue once its worker's lease ran out: this process waits for it and runs none. The lease is given back first,
 * so the next claim finds it free; the queue takes the row only while it is still the dead worker's claim (#520).
 */
async function requeueAbandoned(parts: ChildWorkerParts, row: QueuedChildExecution): Promise<void> {
  const tree = { tenantId: row.tenantId, rootExecutionId: row.executionId };
  const current = await parts.queue.findByTenantIdAndExecutionId(row.tenantId, row.executionId);
  if (!isSameRunningClaim(current, row)) return;
  // #1892: put back, it would be forked and stopped again at once, until the sweep removes it
  if (await isRootOver(parts, current)) return;
  const lease = await parts.leases.tryHold(tree, childTakeOf(parts.queue, current, true));
  if (lease === undefined) return;
  await lease.release();
  await requeuedClaim(parts, current);
}

export function startTargetWorker(
  parts: ChildWorkerParts,
  target: ChildWorkerTarget,
): ChildWorkers {
  const { tenantId, executionId } = target;
  const run = async (): Promise<void> => {
    try {
      const row = await Promise.resolve()
        .then(async () =>
          parts.queue.claimIsolatedWorkerByTenantIdAndExecutionId(
            tenantId,
            executionId,
            await parts.eligibility?.(),
            parts.fairness?.claim(),
          ),
        )
        .catch((error: unknown) => {
          const text = `the child queue could not be read: ${String(error)}`;
          parts.log.warn("child-queue.failed", text, {});
          return undefined;
        });
      if (row === undefined) return;
      if (row.instanceId !== undefined) target.onClaimed?.(row.instanceId);
      parts.fairness?.entered(row);
      // a store that fails is asked again at the parent's next look
      const offRunning = remoteChildSignals.onRunning(
        (child) => void requeueAbandoned(parts, child).catch(() => undefined),
      );
      await runClaimed(parts, row).finally(() => {
        offRunning();
        parts.fairness?.left(row);
      });
    } finally {
      target.onEnded();
    }
  };
  const done = run();
  return { stop: () => done.catch(() => undefined) };
}
