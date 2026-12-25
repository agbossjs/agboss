import { ExecutionRecordStatus } from "../../../infrastructure/execution-record.repository.js";
import type {
  QueuedChildExecution,
  WithdrawalLease,
} from "../../../infrastructure/child-execution-queue.repository.js";
import { deadlineErrorOf } from "../../../budgets/execution-deadline.js";
import { totalCost } from "../../../finops/usage.js";
import { ChildPlacement } from "../../child-placement.js";
import { ExecutionError } from "../../../core/error-families/run-errors.js";
import { StepError } from "../../../core/error-families/step-errors.js";
import { stepCoordinatesOf } from "../../../graph/step-coordinates.js";
import { ComponentKind } from "../records.js";
import { entryKeyOf, isForOwnSnapshot, ownSnapshotKeyOf } from "../../../resume/child-entries.js";
import { encodedRun, type RemoteChildRun } from "./remote-child-run.js";
import type { RemoteChildSite } from "./remote-child.js";

/**
 * A child that had begun and is given up for want of a worker (#1897): it ends for its parent like every failed child, undone and
 * counted. The row of one that can be undone is still in the queue: its undo closes it, once what a lost worker left open is named.
 */
export class BegunChildLeft extends Error {
  override name = "BegunChildLeft";

  constructor(readonly failure: Error) {
    super(failure.message);
  }
}

/** When a parent stops waiting for a claim, and with what error. */
interface WaitEnd {
  readonly at: number;
  readonly failure: (now: Date) => Error;
}

/** The error of a child nobody claimed since `since`. */
const unavailableOf = (site: RemoteChildSite, waitedMs: number): Error =>
  new StepError.ChildWorkerUnavailable({
    ...stepCoordinatesOf(site.workflow, ComponentKind.Workflow),
    childExecutionId: site.executionId,
    workflow: site.workflow,
    waitedMs,
    message: `Child workflow "${site.workflow}" (execution ${site.executionId}) was claimed by no other worker in ${String(waitedMs)} ms: ChildPlacement.OtherWorker never runs on the instance that launched it`,
  });

/** The end of a wait that began at `since`: an `OtherWorker` child's claim timeout or the execution's deadline, whichever is first; none for another child without a deadline. */
function waitEndOf(site: RemoteChildSite, since: number): WaitEnd | undefined {
  const { bound } = site;
  const ends: WaitEnd[] = [];
  // first in the list: of two ends at one time the deadline's is told
  if (bound !== undefined) {
    const { deadline, path, usage } = bound;
    const place = { path, usage: [], spentUsd: totalCost(usage) };
    ends.push({ at: Date.parse(deadline.at), failure: () => deadlineErrorOf(deadline, place) });
  }
  if (site.placement === ChildPlacement.OtherWorker)
    ends.push({
      at: since + site.children.claimTimeout,
      failure: (now) => unavailableOf(site, now.getTime() - since),
    });
  return ends.sort((one, other) => one.at - other.at)[0];
}

/**
 * Takes the queued child away under `lease`, the parent's as it confirmed it just now; `false` when a worker has claimed the child. The
 * parent may freeze after that confirmation: a store that sees the leases refuses the withdrawal then (`ExecutionError.Fenced`). It refuses
 * a healthy parent too whose other branch started a step meanwhile, for that takes the yielded lease back under a new token: the lease is
 * confirmed once more, and the child withdrawn under the token it has now.
 */
export async function isWithdrawn(
  { children, tenantId, executionId }: RemoteChildSite,
  lease: WithdrawalLease | undefined,
): Promise<boolean> {
  const { queue, confirmHeld, areLeasesBesideQueue } = children;
  let checked = areLeasesBesideQueue === true ? lease : undefined;
  for (;;)
    try {
      return await queue.withdrawByTenantIdAndExecutionIdIfQueued(tenantId, executionId, checked);
    } catch (error) {
      if (checked === undefined || !(error instanceof ExecutionError.Fenced)) throw error;
      const now = await confirmHeld?.();
      // the same token refused: the store holds the lease for somebody else
      if (now === undefined || now.token === checked.token) throw error;
      checked = now;
    }
}

/**
 * Whether a worker claimed the child as its parent gives it up. One that had begun and can be undone stays in the queue: its undo closes
 * it (`settled-children.ts`). Any other is withdrawn.
 */
async function isClaimedNow(
  site: RemoteChildSite,
  begun: boolean,
  lease: WithdrawalLease | undefined,
): Promise<boolean> {
  if (!begun || !site.isUndoable) return !(await isWithdrawn(site, lease));
  const { children, tenantId, executionId } = site;
  const current = await children.queue.findByTenantIdAndExecutionId(tenantId, executionId);
  return current?.status !== ExecutionRecordStatus.Queued;
}

/**
 * Whether a queued child's wait for a claim is over and a worker claimed it just now (#1286a): an `OtherWorker` child waits for its
 * claim timeout at most, one of any placement until the execution's deadline. Past that the row is withdrawn atomically, only while it
 * is still `Queued`, and the parent's step fails (D9): a worker that comes later never runs a child its parent gave up on.
 * When a claim won the race the child is no longer the parent's to give up: `true`, the parent
 * reads the row again and waits for it. `false`: nothing is due.
 * `waitedSince`: when this wait of the parent began (#1897). A pause, a hold or the time until another instance took the parent over does
 * not count: the child has its whole timeout again after each. Nor does the time a worker ran it: a child whose worker was lost is
 * queued again, and waits from then on. The bound that comes first gives its own error. A child a worker runs is under the same
 * deadline itself: its parent does not cut it off.
 * `hasBegun`: whether a worker ran the child before it was lost. Then it ends as `BegunChildLeft`.
 */
export async function lostToClaim(
  site: RemoteChildSite,
  row: QueuedChildExecution,
  waitedSince: Date,
  hasBegun: () => Promise<boolean>,
): Promise<boolean> {
  const { clock, confirmHeld } = site.children;
  // kept for a build of its own snapshot (#1614): the answer it waits with outlives every claim timeout
  if (row.status !== ExecutionRecordStatus.Queued || isForOwnSnapshot(row)) return false;
  const end = waitEndOf(site, Math.max(waitedSince.getTime(), row.queuedAt.getTime()));
  const now = clock.now();
  if (end === undefined || now.getTime() < end.at) return false;
  // a parent that was frozen past its lease gives up nothing of the instance that took its tree over
  const lease = await confirmHeld?.();
  const begun = await hasBegun();
  if (await isClaimedNow(site, begun, lease)) return true;
  throw begun ? new BegunChildLeft(end.failure(now)) : end.failure(now);
}

/**
 * The wait of a parent whose tree lets no new step start (#1882): an `AfterStep` pause or stop. A child that a worker runs is the step
 * in flight, waited for. One that nobody runs — queued, or claimed or parked under the mark — starts nothing until the tree goes on:
 * the wait ends with the pause or the stop, as a step refused by it does, or the parent would never rest.
 */
export async function assertNotResting(
  site: RemoteChildSite,
  row: QueuedChildExecution,
): Promise<void> {
  const stopped = site.children.stoppedAfterStep?.();
  if (stopped === undefined) return;
  if (row.status === ExecutionRecordStatus.Queued || (await site.children.isIdle(row)))
    throw stopped;
}

/** Queues `site` with `run`, and keeps the snapshot its row names; `true` when this call queued it. `isKept`: as in `rowOf`. */
export async function savedChild(
  site: RemoteChildSite,
  run: RemoteChildRun,
  isKept = false,
): Promise<boolean> {
  const row = await rowOf(site, run, isKept);
  const isQueued = await site.children.queue.saveIfAbsent(row);
  await site.children.keepSnapshot?.(row);
  return isQueued;
}

/** A queue row for `site` with `run`; `isKept`: only a build of this instance's own snapshot may claim it (#1614). */
async function rowOf(
  site: RemoteChildSite,
  run: RemoteChildRun,
  isKept: boolean,
): Promise<QueuedChildExecution> {
  const build = site.children.build?.();
  const { tenantId, rootExecutionId } = site;
  const pin = (await site.children.pinOf?.({ tenantId, rootExecutionId })) ?? "";
  const { rootWorkflow: root, parentWorkflow: parent, node } = site;
  const entryKey = entryKeyOf({ root, parent, node });
  return {
    tenantId: site.tenantId,
    executionId: site.executionId,
    rootExecutionId: site.rootExecutionId,
    parentExecutionId: site.parentExecutionId,
    rootWorkflow: site.rootWorkflow,
    workflow: site.workflow,
    depth: site.depth,
    status: ExecutionRecordStatus.Queued,
    run: await encodedRun(site.checkpointer.serde, run),
    queuedAt: site.children.clock.now(),
    // the tenant's share in a `TenantWeighted` claim of the queue (#1616)
    tenantWeight: run.initial.contexts.tenant.weight,
    placement: site.placement,
    // an OtherWorker child is never claimed by the instance that launches it (#1286)
    ...(site.placement === ChildPlacement.OtherWorker
      ? { excludeInstanceId: site.children.instanceId }
      : {}),
    // the build that queued it and where from: a claim by another build takes it only when that build may continue it (#1465)
    ...(build === undefined
      ? {}
      : {
          buildId: build.buildId,
          snapshotHash: build.snapshotHash,
          buildSequence: build.buildSequence,
          entryKey: `${isKept ? ownSnapshotKeyOf(entryKey) : entryKey}${pin}`,
        }),
  };
}
