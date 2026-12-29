import { expect } from "vitest";
import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { childDepthFairnessCases } from "./child-execution-queue-depth-fairness.cases.js";
import { CLAIMABLE_FAIRNESS_CASES } from "./child-execution-queue-claimable.cases.js";
import { ISOLATED_FAIRNESS_CASES } from "./child-queue-isolated-fairness.cases.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { queueFairnessGroups } from "./queue-fairness.cases.js";
import {
  GIVE_BACK,
  Queue,
  ROUND_ROBIN,
  cappedAt,
  neededOf,
  withoutCapabilities,
  type FairnessSubject,
  type LeavingRunning,
  type PutBack,
} from "./queue-fairness-subject.js";
import { queuedChild as child } from "./queued-child.js";

/**
 * #1616 on the child queue: the cases every queue passes (`queueFairnessGroups`) over its children; a deeper child goes before a
 * shallower one whatever its tenant's turn (a parent that waits for it can always finish); and a child the claiming build may
 * not continue (#1465) never charges its tenant.
 */

const START = Date.parse("2026-01-05T09:00:00Z");
const ENTRY = "items-workflow:items-workflow:launch";

type Store = ChildExecutionQueueRepository;

/** A child's pass that ended with `status`, as its worker says it. */
const ended = (
  status:
    ExecutionRecordStatus.Answered | ExecutionRecordStatus.Paused | ExecutionRecordStatus.Failed,
): LeavingRunning<Store> => ({
  how: `completeByTenantIdAndExecutionId as ${status}`,
  leave: (store, tenant, id) => store.completeByTenantIdAndExecutionId(tenant, id, { status }),
});

/** What puts the claim back that `store` reads now, in the turn the row had (#1892). */
async function putBackOf(store: Store, tenant: string, id: string): Promise<PutBack<Store>> {
  const { claimedAt, queuedAt } = (await store.findByTenantIdAndExecutionId(tenant, id)) ?? {};
  if (claimedAt === undefined || queuedAt === undefined) return () => Promise.resolve(false);
  return (by) => by.requeueIfClaimed(tenant, id, claimedAt, queuedAt);
}

/** Puts the claimed row back, as a worker that got no lease does. */
const putBack = async (store: Store, tenant: string, id: string): Promise<boolean> =>
  (await putBackOf(store, tenant, id))(store);

/** Saves the claimed row again with its claim: a queue takes that as putting it back too. */
async function savedAgain(store: Store, tenant: string, id: string): Promise<boolean> {
  const claimed = await store.findByTenantIdAndExecutionId(tenant, id);
  return claimed !== undefined && store.saveIfAbsent(claimed);
}

/** The child queue under the shared cases. */
const CHILDREN: FairnessSubject<Store> = {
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
  putBack,
  putBackOf,
  markWaiting: (store, { tenant, id, token }, isWaiting) =>
    neededOf(
      "markWaitingForChildren",
      store.markWaitingForChildren?.(tenant, id, isWaiting, token),
    ),
  hasQueuedUnderCap: (store, fairness) =>
    neededOf("hasQueuedUnderCap", store.hasQueuedUnderCap?.(fairness)),
  leaving: [
    ended(ExecutionRecordStatus.Answered),
    ended(ExecutionRecordStatus.Paused),
    ended(ExecutionRecordStatus.Failed),
    { how: "requeueIfClaimed", leave: putBack },
    { how: "saveIfAbsent of its own claim", leave: savedAgain },
  ],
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
  ...childDepthFairnessCases(),
  {
    name: "fair claim (#1616): a claim saved again costs its tenant no turn",
    run: async ({ first }) => {
      await CHILDREN.save(first, { tenant: "A", id: "A-1", at: 0 });
      await CHILDREN.save(first, { tenant: "B", id: "B-1", at: 10 });
      expect(await CHILDREN.claim(first, ROUND_ROBIN)).toBe("A-1");
      expect(await savedAgain(first, "A", "A-1")).toBe(true);

      // level again, and the longer waiting: had the charge stayed, B would be first
      expect(await CHILDREN.claim(first, ROUND_ROBIN)).toBe("A-1");
    },
  },
  {
    name: "fair claim (#1616): a claim put back twice, or by one who lost it, is given back once (#1892)",
    run: async ({ first, second }) => {
      const queue = new Queue(CHILDREN);
      expect(await GIVE_BACK.claimed(queue, first)).toBe("A-1 A-2");
      const claimed = await first.findByTenantIdAndExecutionId("A", "A-1");
      const claimedAt = claimed?.claimedAt ?? new Date(0);
      const again = () => second.requeueIfClaimed("A", "A-1", claimedAt, new Date(START));

      expect(await second.requeueIfClaimed("A", "A-1", new Date(0), new Date(START))).toBe(false);
      expect([await again(), await again()]).toEqual([true, false]);

      expect(await GIVE_BACK.next(queue, first)).toBe(GIVE_BACK.once);
    },
  },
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
    name: "fair claim (#1616): a tree deleted from the queue frees the places of its running children",
    run: async ({ first, second }) => {
      await CHILDREN.save(first, { tenant: "A", id: "A-1", at: 0 });
      expect(await CHILDREN.claim(first, cappedAt(1))).toBe("A-1");
      await first.saveIfAbsent(child("A-other", { tenantId: "A", rootExecutionId: "root-2" }));
      expect(await CHILDREN.claim(second, cappedAt(1))).toBeUndefined();

      await first.deleteAllByTenantIdAndRootExecutionId("A", "root-1");

      expect(await CHILDREN.claim(second, cappedAt(1))).toBe("A-other");
    },
  },
  {
    name: "fair claim (#1616): a deeper child of a tenant at its cap waits, and another tenant's shallower one goes",
    run: async ({ first }) => {
      await CHILDREN.save(first, { tenant: "A", id: "A-1", at: 0 });
      expect(await CHILDREN.claim(first, cappedAt(1))).toBe("A-1");
      await first.saveIfAbsent(child("A-deep", { tenantId: "A", depth: 5 }));
      await CHILDREN.save(first, { tenant: "B", id: "B-1", at: 9 });

      expect(await CHILDREN.claim(first, cappedAt(1))).toBe("B-1");
      expect(await CHILDREN.claim(first, cappedAt(1))).toBeUndefined();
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
  {
    name: "fair claim (#1616): the build's filter holds under a cap and with excluded tenants (#1465)",
    run: async ({ first }) => {
      await first.saveIfAbsent(stamped("A-1", "A", 0, "h2"));
      await first.saveIfAbsent(stamped("A-2", "A", 1, "h1"));
      await first.saveIfAbsent(stamped("A-3", "A", 2, "h1"));
      await first.saveIfAbsent(stamped("B-1", "B", 3, "h2"));
      await first.saveIfAbsent(stamped("B-2", "B", 4, "h1"));
      const claimed = async (fairness: QueueClaimFairness) =>
        (await first.claimFirstByStatusQueuedOrderByDepthDesc(BUILD, fairness))?.executionId;

      expect(await claimed({ ...cappedAt(1), excludeTenantIds: ["B"] })).toBe("A-2");
      expect(await claimed({ ...cappedAt(1), excludeTenantIds: ["B"] })).toBeUndefined();
      expect(await claimed(cappedAt(1))).toBe("B-2");
      expect(await claimed(cappedAt(1))).toBeUndefined();
      expect(await claimed(cappedAt(2))).toBe("A-3");
    },
  },
];

/** Every case of the suite below. */
export const CHILD_FAIRNESS_GROUPS = queueFairnessGroups(CHILDREN, [
  ...CHILD_FAIRNESS_CASES,
  ...CLAIMABLE_FAIRNESS_CASES,
  ...ISOLATED_FAIRNESS_CASES,
]);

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
    CHILD_FAIRNESS_GROUPS,
    pingOf,
  );
}
