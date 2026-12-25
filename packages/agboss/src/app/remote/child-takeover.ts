import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { ExecutionTreeRepository } from "../../infrastructure/execution-tree.repository.js";
import { decodedRun } from "../../flow/runtime/remote/remote-child-run.js";
import { readingGraphOf } from "../../run/run-budgets.js";
import type { AppDeps } from "../app-deps.js";
import type { HeldExecutionLease } from "../execution-leases.js";
import { raisedHold } from "../framework-hold.js";
import { orReleased } from "../lease-guard.js";
import {
  readingLimitReached,
  takeoverLimitReached,
  type TakeoverLimitError,
} from "../takeover-limit.js";
import { childTakeOf } from "./child-registry.js";
import type { ChildWatchParts } from "./child-watch.js";
import { isTreeStill } from "./pre-held.js";
import type { QueuedChildParts } from "./queued-child-run.js";

/**
 * The takeover of a child whose worker died (#1878): counted under the child's own lease, before the child is queued again, as a root's is
 * before its pass. At the limit the whole tree is held; the row stays `Running`, as that of a child its tree's hold stopped: the parent's
 * holder parks the tree, and once the hold is lifted a worker takes the child again.
 */
interface ReclaimParts extends QueuedChildParts {
  readonly queue: ChildExecutionQueueRepository;
  readonly trees: ExecutionTreeRepository;
  readonly records: ChildWatchParts["records"];
}

/** The tree of `row` held for `reached`, its row left as it is. */
async function heldForChild(
  { leases }: ReclaimParts,
  deps: AppDeps,
  row: QueuedChildExecution,
  held: { readonly threadId: string; readonly reached: TakeoverLimitError },
): Promise<true> {
  const { tenantId, rootExecutionId: runId } = row;
  const { threadId, reached } = held;
  const state = { tenantId, threadId, runId, startedVersion: deps.config.version };
  await raisedHold({ deps, leases }, state, reached.reason, reached);
  return true;
}

/** Whether the child's last workers died one after another while they read it, asked before it is read: its thread is the root record's. */
async function isHeldUnread(
  parts: ReclaimParts,
  deps: AppDeps,
  row: QueuedChildExecution,
  { reading }: HeldExecutionLease,
): Promise<boolean> {
  const { tenantId, rootExecutionId, executionId } = row;
  const taken = { tree: { tenantId, rootExecutionId }, executionId };
  const reached = await readingLimitReached({ deps, trees: parts.trees }, taken, reading);
  if (reached === undefined) return false;
  const record = await deps.turns.findByTenantIdAndRunId(tenantId, rootExecutionId);
  // no record: its tree ended, and there is nothing to hold and nothing to run
  if (record === undefined) return true;
  return heldForChild(parts, deps, row, { threadId: record.threadId, reached });
}

/** Whether the takeover reached the limit, and so held the child's tree. A child nothing can be read of counts none: its next run says why. */
async function isHeldAtLimit(
  parts: ReclaimParts,
  row: QueuedChildExecution,
  lease: HeldExecutionLease,
): Promise<boolean> {
  // its last worker gave the lease back: nothing to count, and nothing to read
  if (lease.taken?.previousToken === undefined) return false;
  const root = parts.registry.rootOf(row.rootWorkflow);
  const child = parts.registry.depsOf(row.workflow);
  if (root === undefined || child === undefined) return false;
  const { deps } = root;
  if (await isHeldUnread(parts, deps, row, lease)) return true;
  const run = await decodedRun(parts.serde, row.run).catch(() => undefined);
  if (run === undefined) {
    await lease.reading?.read();
    return false;
  }
  const { tenantId, rootExecutionId, executionId } = row;
  const taken = {
    tree: { tenantId, rootExecutionId },
    executionId,
    threadId: run.threadId,
    checkpointThread: run.thread,
    graph: readingGraphOf(child),
    claim: row.claimedAt?.toISOString(),
  };
  const counting = { deps, trees: parts.trees };
  const reached = await takeoverLimitReached(counting, taken, lease.taken, lease.reading);
  if (reached === undefined) return false;
  return heldForChild(parts, deps, row, { threadId: run.threadId, reached });
}

/** The lease of a running child whose worker lost it; `undefined` when another has it, the claim moved on, or the tree is held, paused at once or over. */
export async function reclaimedLease(
  parts: ReclaimParts,
  row: QueuedChildExecution,
): Promise<HeldExecutionLease | undefined> {
  // a tree that is held (#1763) or paused at once runs no child, nor one that ended (#1892): its worker would meet the same again at once
  if (await isTreeStill(parts, row)) return undefined;
  const take = { ...childTakeOf(parts.queue, row, true), isReading: true };
  const tree = { tenantId: row.tenantId, rootExecutionId: row.executionId };
  const lease = await parts.leases.tryHold(tree, take);
  if (lease === undefined) return undefined;
  if (!(await orReleased(lease, () => isHeldAtLimit(parts, row, lease)))) return lease;
  await lease.release();
  return undefined;
}
