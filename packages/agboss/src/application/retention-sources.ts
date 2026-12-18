import { Ttl, type Milliseconds } from "../units/index.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { RetentionSources } from "../infrastructure/retention-sweep.js";
import { fileExpiryOf } from "./file-expiry.js";
import { a2aExpiriesOf } from "./a2a-expiries.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * What every look of the recovery sweep removes once its retention is over, and where a closed
 * pause's answer is logged before its record goes (#939): the application's stores and retentions.
 */
/** The workflows' idle-thread ttls (#1303): each workflow whose memory keeps a thread for a duration. */
const threadTtlsOf = (assembled: AssembledApplication): ReadonlyMap<string, Milliseconds> =>
  new Map(
    assembled.workflows.flatMap((workflow): [string, Milliseconds][] => {
      // the workflow's own `@Memory({ ttl })` wins, `Ttl.Forever` included; the application's fallback covers the rest (#1030)
      const ttl = workflow.memories?.threadTtl ?? assembled.idleThreadTtl;
      return ttl === undefined || ttl === Ttl.Forever ? [] : [[workflow.config.name, ttl]];
    }),
  );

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
  treeRecords: infrastructure.records,
  auditLogRetention: assembled.auditLogRetention,
  threadRecords: infrastructure.records,
  threadTtls: threadTtlsOf(assembled),
  expiries: [
    // the ended roots of the durable queue (#1614), as long as the pause records stay: an unkeyed row then, a keyed one once its business key ran out too
    {
      what: "the ended roots of the root queue",
      remove: (cutoff) => infrastructure.rootQueue.deleteExpiredBefore(cutoff),
      retention: assembled.pauseRecordRetention,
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
