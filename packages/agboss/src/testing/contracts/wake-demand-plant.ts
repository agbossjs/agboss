import { InterruptMode } from "../../app/interrupt-types.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { StatusTrigger, ThreadStatus, type StatusContext } from "../../turns/index.js";
import { minutes, seconds, usd } from "../../units/index.js";
import type { VirtualClock } from "../clock.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";
import { StoreConformanceError } from "./store-conformance-check.js";
import type { TreePlan, WakeDemandStores } from "./wake-demand-data.js";
import { plantRefusals } from "./wake-refusals-plant.js";
import { plantPause, threadOf, WAIT } from "./wake-demand-plant-pauses.js";

/**
 * Writes planted trees (#786) through the stores' own operations, never into their rows: what was before `WAIT` first, the
 * wait, then what is still fresh now. So a lease taken before it has expired and a claim made before it is stuck.
 */

export type FullStores = Required<WakeDemandStores>;

const missing = (name: string, what: string): StoreConformanceError =>
  new StoreConformanceError({ problems: [`${name}: the wake demand contract reads ${what} too`] });

/** The stores the contract needs, or what the set lacks. */
export function fullStoresOf(name: string, stores: WakeDemandStores): FullStores {
  const { records, pausedExecutions, childQueue, rootQueue } = stores;
  if (records === undefined || pausedExecutions === undefined)
    throw missing(name, "the records and the pauses");
  if (childQueue === undefined || rootQueue === undefined)
    throw missing(name, "the child queue and the root queue");
  return { leases: stores.leases, records, pausedExecutions, childQueue, rootQueue };
}

const STATUSES = {
  queued: ExecutionRecordStatus.Queued,
  running: ExecutionRecordStatus.Running,
  paused: ExecutionRecordStatus.Paused,
  answered: ExecutionRecordStatus.Answered,
  failed: ExecutionRecordStatus.Failed,
} as const;

const HISTORY: Readonly<Record<Exclude<TreePlan["history"], "rest">, StatusContext>> = {
  "externally-paused": {
    toStatus: ThreadStatus.ExternallyPaused,
    trigger: StatusTrigger.Pause,
  },
  held: { toStatus: ThreadStatus.Held, trigger: StatusTrigger.Hold },
  unpaused: { toStatus: ThreadStatus.Paused, trigger: StatusTrigger.Unpause },
  lifted: { toStatus: ThreadStatus.Paused, trigger: StatusTrigger.LiftHold },
};

const keyOf = ({ tenantId, id }: TreePlan) => ({ tenantId, rootExecutionId: id });

async function plantRecord({ records }: FullStores, tree: TreePlan): Promise<void> {
  if (tree.build !== undefined)
    await records.builds.stampExecution({
      ...keyOf(tree),
      application: "wake-demand",
      build: { buildId: tree.build, snapshotHash: tree.build, buildSequence: 1 },
    });
  if (tree.record === "none") return;
  const { tenantId, workflow, id } = tree;
  const threadId = await records.createThread({ workflow, tenantId, threadId: threadOf(tree) });
  await records.append(
    {
      runId: id,
      threadId,
      tenantId,
      workflow,
      task: "refund order 7",
      replyWith: "",
      status: STATUSES[tree.record],
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
      promptVersion: "p1",
      modelVersion: "m1",
      replayOf: null,
      configVersion: "1.0.0",
      configHash: "hash",
    },
    tree.history === "rest" ? undefined : HISTORY[tree.history],
  );
}

/** A row that was claimed a while ago: its claimer died, it was parked by `app.pause` (#1890), or it ended. */
const CLAIMED_ONCE: readonly TreePlan["rootRow"][] = ["stuck", "parked", "ended"];

/** A claimed root row; claimed at once, so that no other row waits when it is. */
async function plantClaimedRoot(stores: FullStores, tree: TreePlan): Promise<void> {
  const { tenantId, id, build } = tree;
  await enqueued(stores, tree);
  const eligibility = { selfBuildId: build, buildSequence: 1, entries: [] };
  const claimed = await stores.rootQueue.claimNextQueued(eligibility);
  if (claimed?.executionId !== id) throw new Error(`the root ${id} was not claimed`);
  if (tree.rootRow === "parked")
    await stores.rootQueue.parkByTenantIdAndExecutionId(tenantId, id, claimed.claimedAt);
  if (tree.rootRow === "ended")
    await stores.rootQueue.completeByTenantIdAndExecutionId(
      tenantId,
      id,
      ExecutionRecordStatus.Answered,
    );
}

const enqueued = ({ rootQueue }: FullStores, tree: TreePlan) =>
  rootQueue.enqueue(
    queuedRoot(tree.id, {
      tenantId: tree.tenantId,
      threadId: threadOf(tree),
      workflow: tree.workflow,
      targetBuildId: tree.build,
      isShadowDryRun: tree.isShadow ? true : undefined,
    }),
  );

const childOf = (tree: TreePlan): string => `child-${tree.id}`;

const saveChild = ({ childQueue }: FullStores, tree: TreePlan) =>
  childQueue.saveIfAbsent(
    queuedChild(childOf(tree), {
      tenantId: tree.tenantId,
      rootExecutionId: tree.id,
      parentExecutionId: tree.id,
      rootWorkflow: tree.workflow,
      buildId: tree.build,
    }),
  );

async function plantClaimedChild(stores: FullStores, tree: TreePlan): Promise<void> {
  const { tenantId, childRow } = tree;
  const child = childOf(tree);
  await saveChild(stores, tree);
  const claimed = await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
  if (claimed?.executionId !== child) throw new Error(`the child ${child} was not claimed`);
  if (childRow === "lost") await stores.leases.acquire(tenantId, child, seconds(30));
  if (childRow === "ended")
    await stores.childQueue.completeByTenantIdAndExecutionId(tenantId, child, {
      status: ExecutionRecordStatus.Answered,
    });
}

async function plantLease({ leases }: FullStores, tree: TreePlan): Promise<void> {
  if (tree.lease === "none" || tree.lease === "held") return;
  const lease = await leases.acquire(tree.tenantId, tree.id, seconds(30));
  if (lease === undefined) throw new Error(`no lease of ${tree.id}`);
  if (tree.lease === "released") await leases.release(lease);
  if (tree.lease === "retired") await leases.retire(lease);
}

/** How far away a hold's next action is when it is not due. */
const LATER = minutes(10);

/** A hold as its policy's look left it: due as it is raised, or planned for later, or for never. */
async function plantHold(leases: FullStores["leases"], tree: TreePlan): Promise<void> {
  const key = keyOf(tree);
  const { heldAt, holdEpoch } = await leases.raiseFrameworkHold(key, {
    reason: HoldReason.NoCompatibleBuild,
  });
  if (tree.holdAction === "due") return;
  const at = tree.holdAction === "later" ? heldAt + LATER : null;
  await leases.planHoldAction?.(key, { holdEpoch, at });
}

async function plantMarks({ leases }: FullStores, tree: TreePlan): Promise<void> {
  const key = keyOf(tree);
  if (tree.isHeld) await plantHold(leases, tree);
  if (tree.isPaused) await leases.requestPause(key, { mode: InterruptMode.AfterStep });
  if (tree.isStopRequested) await leases.requestStop(key, InterruptMode.AfterStep);
  if (tree.isCancelRequested) await leases.requestCancel(key);
}

async function plantOld(stores: FullStores, tree: TreePlan): Promise<void> {
  await plantRecord(stores, tree);
  if (tree.pause !== undefined) await plantPause(stores, tree, tree.pause);
  if (CLAIMED_ONCE.includes(tree.rootRow)) await plantClaimedRoot(stores, tree);
  if (tree.childRow !== "none" && tree.childRow !== "queued") await plantClaimedChild(stores, tree);
  await plantLease(stores, tree);
}

/** What a live instance holds now. */
async function plantFresh(stores: FullStores, tree: TreePlan): Promise<void> {
  if (tree.rootRow === "claimed") await plantClaimedRoot(stores, tree);
  const held = [
    ...(tree.lease === "held" ? [tree.id] : []),
    ...(tree.childRow === "held" ? [childOf(tree)] : []),
  ];
  for (const execution of held)
    if ((await stores.leases.acquire(tree.tenantId, execution, minutes(1))) === undefined)
      throw new Error(`no lease of ${execution}`);
}

/** The queued rows, after every claim; then the marks, the erasure last: it refuses every write after it. */
async function plantWaiting(stores: FullStores, tree: TreePlan): Promise<void> {
  if (tree.rootRow === "queued") await enqueued(stores, tree);
  if (tree.childRow === "queued") await saveChild(stores, tree);
  await plantMarks(stores, tree);
  await plantRefusals(stores, tree);
  if (tree.isErased) await stores.leases.markErased(keyOf(tree));
}

/** Plants `trees` and returns with the clock at the moment the plans speak of. */
export async function plantTrees(
  stores: FullStores,
  trees: readonly TreePlan[],
  clock: VirtualClock,
): Promise<void> {
  for (const tree of trees) await plantOld(stores, tree);
  await clock.advance(WAIT);
  for (const tree of trees) await plantFresh(stores, tree);
  for (const tree of trees) await plantWaiting(stores, tree);
}
