import { ms, Ttl, type Milliseconds } from "../units/index.js";
import { effectiveRunTtlOf } from "./run-ttl.js";
import { treeMetadataHorizonOf, type EndedTreeSources } from "../infrastructure/ended-tree-gc.js";
import { endedTreeOf } from "../infrastructure/ended-tree.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { RetentionSources } from "../infrastructure/retention-sweep.js";
import { fileExpiryOf } from "./file-expiry.js";
import { a2aExpiriesOf } from "./a2a-expiries.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * What every look of the recovery sweep removes once its retention is over, and where a closed
 * pause's answer is logged before its record goes (#939): the application's stores and retentions.
 */
/** How many expired reflection rows one removal takes: the sweep asks again within its budget (#1661). */
const REFLECTION_PER_REMOVAL = 500;

/** `runTtl: Ttl.None`: a thread is idle as soon as no run of it is live. */
const NO_KEEPING: Milliseconds = ms(0);

/** The workflows' idle-thread ttls (#1303): each workflow whose memory keeps a thread for a duration. */
const threadTtlsOf = (assembled: AssembledApplication): ReadonlyMap<string, Milliseconds> =>
  new Map(
    assembled.workflows.flatMap((workflow): [string, Milliseconds][] => {
      // the workflow's own `@Memory({ ttl })` wins, `Ttl.Forever` included; then its `runTtl`, then the application's (#1030, #1661)
      const ttl = effectiveRunTtlOf(workflow, assembled);
      if (ttl === undefined || ttl === Ttl.Forever) return [];
      // `Ttl.None` keeps no run: its thread goes at the next look, once no run of it is live
      return [[workflow.config.name, ttl === Ttl.None ? NO_KEEPING : ttl]];
    }),
  );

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
  const ended = endedTreeOf(infrastructure.records);
  return {
    leases: infrastructure.executionLeases,
    builds: infrastructure.records.builds,
    // a record that is gone ended with its run's TTL: its metadata may go; a live, paused or forever-kept one stays
    isEnded: async (tree) => {
      const record = await infrastructure.records.findByTenantIdAndRunId(
        tree.tenantId,
        tree.rootExecutionId,
      );
      return record === undefined ? true : !forever.has(record.workflow) && (await ended(tree));
    },
    horizon: treeMetadataHorizonOf([
      ...ttls.map(({ ttl }) => (ttl === Ttl.None ? 0 : typeof ttl === "number" ? ttl : undefined)),
      assembled.executionRecordRetention,
      assembled.auditLogRetention,
      assembled.ledgerEntryRetention,
    ]),
  };
};

export const retentionSourcesOf = (
  infrastructure: Infrastructure,
  assembled: AssembledApplication,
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
  expiries: [
    // the ended roots of the durable queue (#1614), as long as the pause records stay: an unkeyed row then, a keyed one once its business key ran out too
    {
      what: "the ended roots of the root queue",
      remove: (cutoff) => infrastructure.rootQueue.deleteExpiredBefore(cutoff),
      retention: assembled.pauseRecordRetention,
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
    fileExpiryOf({
      files: infrastructure.a2aFiles,
      clock: businessClockOf(infrastructure),
      workflows: assembled.workflows.map((workflow) => workflow.graph.type),
      options: assembled.componentOptions,
      isLive: async ({ tenantId, ownerId }) =>
        (await infrastructure.records.findByTenantIdAndRunId(tenantId, ownerId)) !== undefined ||
        (await infrastructure.a2aTasks.findById({ tenantId, taskId: ownerId })) !== undefined,
    }),
  ],
  outboundCalls: infrastructure.outboundCalls,
  ledger: infrastructure.costLedger,
  ledgerEntryRetention: assembled.ledgerEntryRetention,
});
