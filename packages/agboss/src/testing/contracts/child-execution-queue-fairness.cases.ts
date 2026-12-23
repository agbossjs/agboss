import { expect } from "vitest";
import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import {
  queueFairnessCases,
  withoutCapabilities,
  type FairnessSubject,
} from "./queue-fairness.cases.js";
import { queuedChild as child } from "./queued-child.js";

/**
 * #1616 on the child queue: the cases every queue passes (`queueFairnessCases`) over its children; a deeper child goes before a
 * shallower one whatever its tenant's turn (a parent that waits for it can always finish); and a child the claiming build may
 * not continue (#1465) never charges its tenant.
 */

const START = Date.parse("2026-01-05T09:00:00Z");
const ENTRY = "items-workflow:items-workflow:launch";
const ROUND_ROBIN = { strategy: QueueBalancingStrategy.TenantRoundRobin };

/** The child queue under the shared cases. */
const CHILDREN: FairnessSubject<ChildExecutionQueueRepository> = {
  isCapped: false,
  save: async (store, row) => {
    await store.saveIfAbsent(
      child(row.id, {
        tenantId: row.tenant,
        queuedAt: new Date(START + row.at * 1000),
        tenantWeight: row.weight ?? 1,
      }),
    );
  },
  claim: async (store, fairness) =>
    (await store.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness))?.executionId,
  end: (store, tenant, id) =>
    store.completeByTenantIdAndExecutionId(tenant, id, { status: ExecutionRecordStatus.Answered }),
};

/** The claim of a build of rank 1 that proved only the snapshot `h1` compatible. */
const BUILD: ChildClaimEligibility = {
  buildSequence: 1,
  entries: [{ snapshotHash: "h1", entryKey: ENTRY }],
};

const stamped = (id: string, tenantId: string, at: number, snapshotHash: string) =>
  child(id, {
    tenantId,
    queuedAt: new Date(START + at * 1000),
    buildId: "v1",
    snapshotHash,
    buildSequence: 1,
    entryKey: ENTRY,
  });

const CHILD_FAIRNESS_CASES: readonly ContractCase<ChildExecutionQueueRepository>[] = [
  ...queueFairnessCases(CHILDREN),
  {
    name: "fair claim (#1616): the deepest child goes first, whatever its tenant's turn",
    run: async ({ first }) => {
      await CHILDREN.save(first, { tenant: "A", id: "A-1", at: 0 });
      await CHILDREN.save(first, { tenant: "A", id: "A-2", at: 1 });
      await CHILDREN.save(first, { tenant: "B", id: "B-1", at: 2 });
      expect(await CHILDREN.claim(first, ROUND_ROBIN)).toBe("A-1");
      // A has had its turn and B has not; the child of depth 3 is A's
      await first.saveIfAbsent(child("A-deep", { tenantId: "A", depth: 3 }));

      expect(await CHILDREN.claim(first, ROUND_ROBIN)).toBe("A-deep");
      expect(await CHILDREN.claim(first, ROUND_ROBIN)).toBe("B-1");
    },
  },
  {
    name: "fair claim (#1616): maxConcurrentPerTenant never holds a child back, though its running rows count toward it",
    run: async ({ first, second }) => {
      for (const [id, at] of [
        ["A-1", 0],
        ["A-2", 1],
        ["A-3", 2],
      ] as const)
        await CHILDREN.save(first, { tenant: "A", id, at });
      const capped = {
        strategy: QueueBalancingStrategy.TenantRoundRobin,
        maxConcurrentPerTenant: 1,
      };

      expect(await CHILDREN.claim(first, capped)).toBe("A-1");
      expect(await CHILDREN.claim(second, capped)).toBe("A-2");
      expect(await CHILDREN.claim(first, capped)).toBe("A-3");
    },
  },
  {
    name: "fair claim (#1616): a child the build may not continue is skipped and charges no one (#1465)",
    run: async ({ first }) => {
      await first.saveIfAbsent(stamped("A-1", "A", 0, "h2"));
      await first.saveIfAbsent(stamped("A-2", "A", 1, "h1"));
      await first.saveIfAbsent(stamped("B-1", "B", 2, "h1"));

      expect(
        (await first.claimFirstByStatusQueuedOrderByDepthDesc(BUILD, ROUND_ROBIN))?.executionId,
      ).toBe("A-2");
      expect(
        (await first.claimFirstByStatusQueuedOrderByDepthDesc(BUILD, ROUND_ROBIN))?.executionId,
      ).toBe("B-1");
      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(BUILD, ROUND_ROBIN),
      ).toBeUndefined();
    },
  },
];

/**
 * The fair claim of a child queue (#1616), standalone: `childExecutionQueueContract` does not include it, so a store that does not
 * take `fairness` yet passes its contract, and one that does runs this suite beside it. The target may be the same one: its
 * `capabilities` are of the other contract's cases and are left out here.
 */
export function childQueueFairnessContract(
  target: ContractTarget<ChildExecutionQueueRepository>,
): void {
  registerContract(
    "child queue fairness contract",
    withoutCapabilities(target),
    [{ cases: CHILD_FAIRNESS_CASES }],
    pingOf,
  );
}
