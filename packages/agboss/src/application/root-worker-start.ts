import type { BuiltApp } from "../app/create-app.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { WakeRefusalKind } from "../infrastructure/wake-refusals.js";
import type { WorkerParts } from "./instance-workers.js";

/** A worker that stops. */
interface Stoppable {
  readonly stop: () => Promise<void>;
}

const NONE: Stoppable = { stop: () => Promise.resolve() };

/**
 * The instance's claims of queued roots (#1614, ADR-0045): every workflow of the instance runs the roots queued for it, and
 * nothing is claimed in the fork of an isolated worker, which runs its one child. Loaded and started with the child workers,
 * for the roles that run the background.
 */
export function rootWorkersOf(
  workflows: readonly BuiltApp[],
  parts: WorkerParts,
  interruption: AbortSignal,
): Stoppable {
  if (parts.isolated?.child !== undefined || workflows.length === 0) return NONE;
  const { infrastructure, log } = parts;
  const started = Promise.all([
    lazyLoad(import("../app/remote/root-workers.js")),
    lazyLoad(import("../app/remote/root-eligibility.js")),
  ]).then(([workers, eligible]) =>
    workers.startRootWorkers({
      queue: infrastructure.rootQueue,
      childQueue: infrastructure.childQueue,
      records: infrastructure.records,
      clock: infrastructure.clock,
      log,
      capacity: parts.stepSlots,
      interruption,
      runners: new Map(workflows.map((one) => [one.deps.config.name, one.runQueued])),
      eligibility: eligible.rootEligibilityOf(parts.ownBuild),
      codec: infrastructure.payloadCodec,
      onLeft: async ({ tenantId, executionId }, reason) => {
        const row = { kind: WakeRefusalKind.QueuedRoot, tenantId, rowId: executionId };
        await parts.refuser?.failed({ ...row, rootExecutionId: executionId }, reason);
      },
    }),
  );
  return { stop: async () => (await started).stop() };
}
