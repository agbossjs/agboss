import { ms, Ttl, type Milliseconds } from "../units/index.js";
import { effectiveRunTtlOf } from "./run-ttl.js";
import { historyTtlsOf } from "./history-ttl.js";
import {
  MIN_TREE_METADATA_HORIZON,
  treeMetadataHorizonOf,
  type EndedTreeSources,
} from "../infrastructure/ended-tree-gc.js";
import { finishedTreeOf } from "../infrastructure/ended-tree.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { RetentionSources } from "../infrastructure/retention-sweep.js";
import { isOpenRoot } from "../infrastructure/root-queue-results.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { FileOwner } from "../infrastructure/file.repository.js";
import { fileExpiryOf } from "./file-expiry.js";
import { a2aExpiriesOf } from "./a2a-expiries.js";
import { claimHoldOf } from "../schedules/schedule-policies.js";
import type { AssembledApplication } from "./assemble.js";
import { erasureStoresOf } from "./erasure-stores.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { isTreeGone } from "../infrastructure/tree-gone.js";

/**
 * What every look of the recovery sweep removes once its retention is over, and where a closed
 * pause's answer is logged before its record goes (#939): the application's stores and retentions.
 */
/**
 * `runTtl: Ttl.None`: a thread is idle once no run of it is live. A run that is starting has a thread but no `running`
 * record yet (budgets and memory load in between), so a zero cutoff would remove the thread under it (review 0.1.4, C3): the
 * thread stays as long as an ended tree's metadata does, never under 2 leases.
 */
const NO_KEEPING: Milliseconds = MIN_TREE_METADATA_HORIZON;

/** How many expired reflection rows one removal takes: the sweep asks again within its budget (#1661). */
const REFLECTION_PER_REMOVAL = 500;

/** The workflows' idle-thread ttls (#1303): each workflow whose memory keeps a thread for a duration. */
const threadTtlsOf = (assembled: AssembledApplication): ReadonlyMap<string, Milliseconds> =>
  new Map(
    assembled.workflows.flatMap((workflow): [string, Milliseconds][] => {
      // the workflow's own `@Memory({ ttl })` wins, `Ttl.Forever` included; then its `runTtl`, then the application's (#1030, #1661)
      const ttl = effectiveRunTtlOf(workflow, assembled);
      if (ttl === undefined || ttl === Ttl.Forever) return [];
      // `Ttl.None` keeps no run: its thread goes once no run of it is live and none can be starting
      return [[workflow.config.name, ttl === Ttl.None ? NO_KEEPING : ttl]];
    }),
  );

/** Whether the root waits in the durable queue, is paused there (#1890) or was claimed; a look that fails is no proof that it does not. */
const isRootLive = async (
  { rootQueue }: Pick<Infrastructure, "rootQueue">,
  { tenantId, rootExecutionId }: ExecutionTree,
): Promise<boolean> => {
  try {
    const row = await rootQueue.findByTenantIdAndExecutionId(tenantId, rootExecutionId);
    return row !== undefined && row.erased !== true && isOpenRoot(row);
  } catch {
    return true;
  }
};

/**
 * The ended trees' metadata (#1661): swept past the longest finite run TTL (a `Ttl.None` one is 0), execution record, audit
 * log and ledger entry retention, never under 2 leases; a tree of a workflow that keeps its runs for ever is never swept.
 */
const endedTreesOf = (
  infrastructure: Infrastructure,
  assembled: AssembledApplication,
): EndedTreeSources => {
  const ttls = assembled.workflows.map((workflow) => ({
    name: workflow.config.name,
    ttl: effectiveRunTtlOf(workflow, assembled),
  }));
  const forever = new Set(ttls.filter(({ ttl }) => ttl === Ttl.Forever).map(({ name }) => name));
  const ended = finishedTreeOf(infrastructure.records, infrastructure.pausedExecutions);
  // the build identity in our own records: what this application wrote when it took the tree
  const isOwn: EndedTreeSources["isOwn"] = async ({ tenantId, rootExecutionId }) => {
    const build = await infrastructure.records.builds.executionBuild(tenantId, rootExecutionId);
    return build?.application === assembled.name;
  };
  return {
    leases: infrastructure.executionLeases,
    builds: infrastructure.records.builds,
    application: assembled.name,
    isOwn,
    // a record that is gone ended with its run's TTL, if the tree was ours; a live, paused or forever-kept one stays, and so does an
    // accepted root that waits for its worker without a record (#1614) and an ended tree with an open pause (#1876): the end is for good, no worker could take it afterwards
    isEnded: async (tree, notOurs) => {
      const record = await infrastructure.records.findByTenantIdAndRunId(
        tree.tenantId,
        tree.rootExecutionId,
      );
      if (record !== undefined) return !forever.has(record.workflow) && (await ended(tree));
      if (await isRootLive(infrastructure, tree)) return false;
      const wasOurs = await isOwn(tree);
      if (!wasOurs) notOurs?.();
      return wasOurs;
    },
    // #1689: every store an erasure reaches is asked before a tree's fence row goes
    stores: erasureStoresOf(infrastructure),
    horizon: treeMetadataHorizonOf([
      ...ttls.map(({ ttl }) => (ttl === Ttl.None ? 0 : typeof ttl === "number" ? ttl : undefined)),
      assembled.executionRecordRetention,
      assembled.auditLogRetention,
      assembled.ledgerEntryRetention,
    ]),
  };
};

/**
 * Whether a file's owner is there: an execution's record, an A2A task, or a root that waits in the durable queue or
 * was claimed — accepted, its record left to the worker (#1609). A look that fails is no proof of an orphan: the files stay for the next look.
 *
 * Asked about an owner with no completion only. One whose execution ended is told as completed here (#1689): a file saved long
 * after the end of an execution that kept none finds its completion gone, and would have no time to go. It counts from now on.
 */
const fileOwnerIsLive = (infrastructure: Infrastructure) => {
  const { records, a2aTasks, rootQueue, a2aFiles } = infrastructure;
  const clock = businessClockOf(infrastructure);
  const isFinished = finishedTreeOf(records, infrastructure.pausedExecutions);
  return async ({ tenantId, ownerId }: FileOwner): Promise<boolean> => {
    try {
      const record = await records.findByTenantIdAndRunId(tenantId, ownerId);
      if (record !== undefined) {
        const { workflow } = record;
        if (await isFinished({ tenantId, rootExecutionId: ownerId }))
          await a2aFiles.markOwnerCompleted({
            tenantId,
            ownerId,
            workflow,
            completedAt: clock.now(),
          });
        return true;
      }
      if ((await a2aTasks.findById({ tenantId, taskId: ownerId })) !== undefined) return true;
      return await isRootLive({ rootQueue }, { tenantId, rootExecutionId: ownerId });
    } catch {
      return true;
    }
  };
};

/** Whether a completed owner's tree was erased or collected. A rejection is handled by `FileGoneLook` (warns once, stops asking for this pass, retries next sweep). */
const fileOwnerIsGone =
  ({ executionLeases }: Infrastructure) =>
  (owner: FileOwner): Promise<boolean> =>
    isTreeGone(executionLeases, owner);

/** What the sweep of files asks of an owner, and the expiry built for it. */
const filesExpiryOf = (
  infrastructure: Infrastructure,
  assembled: AssembledApplication,
  log?: FrameworkLog,
) =>
  fileExpiryOf({
    files: infrastructure.a2aFiles,
    clock: businessClockOf(infrastructure),
    workflows: assembled.workflows.map((workflow) => workflow.graph.type),
    options: assembled.componentOptions,
    maxRetryPause: assembled.maxErasureRetryPause,
    log,
    isLive: fileOwnerIsLive(infrastructure),
    isGone: fileOwnerIsGone(infrastructure),
  });

/**
 * How long the root queue remembers an ended root: as long as the pause records stay, and never shorter than a claim of a schedule
 * holds (#1615). Until its claim is over, an enqueue that stalled is accepted; the row says that its run was there already.
 */
const endedRootRetentionOf = ({
  pauseRecordRetention,
  schedules,
  componentOptions,
}: AssembledApplication): Milliseconds =>
  ms(
    Math.max(
      pauseRecordRetention,
      claimHoldOf(undefined),
      ...schedules.map((cls) => claimHoldOf(componentOptions.scheduleMetaOf(cls)?.timeout)),
    ),
  );

/** What is removed at its own age: ended roots, fired slots, ended experiments, reflection rows, A2A records and files. */
const expiriesOf = (
  infrastructure: Infrastructure,
  assembled: AssembledApplication,
  log?: FrameworkLog,
): RetentionSources["expiries"] => [
  // the ended roots of the durable queue (#1614), as long as the pause records stay: an unkeyed row then, a keyed one once its business key ran out too
  {
    what: "the ended roots of the root queue",
    // a root an open reservation names stays past it (#1615): its row says that the slot was started
    remove: async (cutoff) =>
      infrastructure.rootQueue.deleteExpiredBefore(
        cutoff,
        await infrastructure.schedules.findReservedRoots(),
      ),
    retention: endedRootRetentionOf(assembled),
  },
  {
    what: "the fired slots of the schedules",
    remove: (cutoff) => infrastructure.schedules.deleteFiresBefore(assembled.name, cutoff),
    retention: assembled.pauseRecordRetention,
  },
  // the ended experiments and their pins (#1665): each row carries the end of its own retention, so the cutoff is now
  {
    what: "the ended experiments",
    remove: (cutoff) => infrastructure.experiments.deleteExpiredBefore(cutoff),
    retention: ms(0),
  },
  // the reflection rollups and samples (#1664) carry their own expiry: swept though the application records none any more
  {
    what: "the expired reflection rollups and samples",
    batch: REFLECTION_PER_REMOVAL,
    remove: (now) =>
      infrastructure.reflectionRollups.deleteExpiredBefore(now, REFLECTION_PER_REMOVAL),
    retention: ms(0),
  },
  ...a2aExpiriesOf(infrastructure, assembled.endpoints, assembled.componentOptions),
  filesExpiryOf(infrastructure, assembled, log),
];

export const retentionSourcesOf = (
  infrastructure: Infrastructure,
  assembled: AssembledApplication,
  log?: FrameworkLog,
): RetentionSources => ({
  // what is swept was stamped on the business clock (a thread's last turn, a pause's close, a history's end, an audit row): by it
  // the retentions and the idle `@Memory({ ttl })` of a thread are counted (#884) — in production the one clock
  clock: businessClockOf(infrastructure),
  answers: infrastructure.records,
  pauses: infrastructure.pausedExecutions,
  pauseRecordRetention: assembled.pauseRecordRetention,
  meshRequests: infrastructure.meshRequests,
  executionHistory: infrastructure.executionHistory,
  executionRecordRetention: assembled.executionRecordRetention,
  historyTtls: historyTtlsOf(assembled),
  fullPayloadGraceWindow: assembled.fullPayloadGraceWindow,
  fencedEffects: infrastructure.fencedEffects,
  auditLog: infrastructure.auditLog,
  executionStreams: infrastructure.executionStreams,
  treeRecords: infrastructure.records,
  auditLogRetention: assembled.auditLogRetention,
  threadRecords: infrastructure.records,
  threadTtls: threadTtlsOf(assembled),
  endedTrees: endedTreesOf(infrastructure, assembled),
  sweepBudgetPerTick: assembled.sweepBudgetPerTick,
  expiries: expiriesOf(infrastructure, assembled, log),
  outboundCalls: infrastructure.outboundCalls,
  ledger: infrastructure.costLedger,
  ledgerEntryRetention: assembled.ledgerEntryRetention,
});
