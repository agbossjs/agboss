import { expect } from "vitest";
import type {
  RootClaimEligibility,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { ContractCase } from "./define.js";
import { queueFairnessCases, type FairnessSubject } from "./queue-fairness.cases.js";
import { queuedRoot as root } from "./queued-root.js";

/**
 * #1616 on the root queue: the cases every queue passes (`queueFairnessCases`) over its roots, and the rule that a root the
 * claiming build may not start (#1465 R11) never charges its tenant — the build's filter and the fair order are one atomic claim.
 */

const START = Date.parse("2026-01-05T09:00:00Z");
const ENTRY = "items-workflow:items-start";

/** The root queue under the shared cases. */
const ROOTS: FairnessSubject<RootExecutionQueueRepository> = {
  isCapped: true,
  save: async (store, row) => {
    await store.enqueue(
      root(row.id, {
        tenantId: row.tenant,
        queuedAt: new Date(START + row.at * 1000),
        tenantWeight: row.weight ?? 1,
      }),
    );
  },
  claim: async (store, fairness) =>
    (await store.claimNextQueued(undefined, undefined, fairness))?.executionId,
  end: (store, tenant, id) =>
    store.completeByTenantIdAndExecutionId(tenant, id, ExecutionRecordStatus.Answered),
};

/** The claim of a build of rank 1 that proved only the snapshot `h1` compatible. */
const BUILD: RootClaimEligibility = {
  buildSequence: 1,
  entries: [{ snapshotHash: "h1", entryKey: ENTRY }],
};

const stamped = (id: string, tenantId: string, at: number, snapshotHash: string) =>
  root(id, {
    tenantId,
    queuedAt: new Date(START + at * 1000),
    buildId: "v1",
    snapshotHash,
    buildSequence: 1,
  });

export const rootQueueFairnessCases = (): readonly ContractCase<RootExecutionQueueRepository>[] => [
  ...queueFairnessCases(ROOTS),
  {
    name: "fair claim (#1616): a root the build may not start is skipped and charges no one (#1465 R11)",
    run: async ({ first }) => {
      await first.enqueue(stamped("A-1", "A", 0, "h2"));
      await first.enqueue(stamped("A-2", "A", 1, "h1"));
      await first.enqueue(stamped("B-1", "B", 2, "h1"));
      const fairness = { strategy: QueueBalancingStrategy.TenantRoundRobin };

      // A's first root is another build's: had it charged A, B would be first
      expect((await first.claimNextQueued(BUILD, undefined, fairness))?.executionId).toBe("A-2");
      expect((await first.claimNextQueued(BUILD, undefined, fairness))?.executionId).toBe("B-1");
      expect(await first.claimNextQueued(BUILD, undefined, fairness)).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("A", "A-1")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
    },
  },
];
