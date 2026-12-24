import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { registerContract, type ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { ROUND_ROBIN, cappedAt, neededOf } from "./queue-fairness-subject.js";
import { tenantCapLeaseCases } from "./tenant-cap-lease.cases.js";
import {
  claimChild,
  claimRoot,
  endChild,
  endRoot,
  markChild,
  markRoot,
  saveChild,
  saveRoot,
  type TenantCapStores,
} from "./tenant-cap-subject.js";

export type { TenantCapStores };

/**
 * #1616: what the two queues of one backing store share — a tenant's rows at work counted together, its one virtual time — and what
 * the leases and the framework's hold say of a claimed row. A row at work is a claimed one, or a paused one an answer resumed, whose
 * lease lives, that neither waits for its remote children nor belongs to a held tree.
 */

/** Roots and children under one cap, with one virtual time. */
const SHARED_CASES: readonly ContractCase<TenantCapStores>[] = [
  {
    name: "tenant cap (#1616): a running child fills the cap for the roots, and a running root for the children",
    run: async ({ first, second }) => {
      await saveChild(first, "A-child", 0, { root: "gone" });
      await saveRoot(first, "A-root", 1);
      await saveChild(first, "A-later", 2, { root: "gone" });

      expect(await claimChild(first)).toBe("A-child");
      expect(await claimRoot(second)).toBeUndefined();
      expect(await endChild(first, "A-child")).toBe(true);
      expect(await claimRoot(second)).toBe("A-root");
      expect(await claimChild(first)).toBeUndefined();
      expect(await endRoot(second, "A-root")).toBe(true);
      expect(await claimChild(first)).toBe("A-later");
    },
  },
  {
    name: "tenant cap (#1616): claims made at once on both queues never take a tenant over its cap",
    run: async ({ first, second }) => {
      for (const number of [1, 2, 3, 4]) {
        await saveRoot(first, `A-root-${String(number)}`, number);
        await saveChild(first, `A-child-${String(number)}`, number, { root: "gone" });
      }

      const claimed = await Promise.all(
        [first, second, first, second].flatMap((stores) => [
          claimRoot(stores, cappedAt(3)),
          claimChild(stores, cappedAt(3)),
        ]),
      );

      const taken = claimed.filter((id) => id !== undefined);
      expect(taken).toHaveLength(3);
      expect(new Set(taken).size).toBe(3);
    },
  },
  {
    name: "tenant cap (#1616): both queues charge one virtual time — a tenant whose root was claimed is not first among the children",
    run: async ({ first }) => {
      await saveRoot(first, "A-root", 0);
      await saveChild(first, "A-child", 1, { root: "gone" });
      await saveChild(first, "B-child", 2, { root: "gone", tenant: "B" });
      // B waits for a root as well: A's turn there is one B did not have
      await saveRoot(first, "B-root", 3, "B");

      expect(await claimRoot(first, ROUND_ROBIN)).toBe("A-root");
      expect(await claimChild(first, ROUND_ROBIN)).toBe("B-child");
    },
  },
  {
    name: "tenant cap (#1616): least-in-flight counts a tenant's children when it orders the roots",
    run: async ({ first }) => {
      await saveChild(first, "A-child", 0, { root: "gone" });
      await saveRoot(first, "A-root", 1);
      await saveRoot(first, "B-root", 2, "B");
      const fairness = { strategy: QueueBalancingStrategy.TenantLeastInFlight };
      // claimed in arrival order: that charged no virtual time
      expect(await claimChild(first, { strategy: QueueBalancingStrategy.Fifo })).toBe("A-child");

      expect(await claimRoot(first, fairness)).toBe("B-root");
    },
  },
  {
    name: "tenant cap (#1616): a cap of one drains a tree of any depth — a parent that waits takes no place, and one leaf works at a time",
    run: async ({ first, second }) => {
      await saveRoot(first, "A-root", 0);
      await saveRoot(first, "A-next", 1);
      expect(await claimRoot(first)).toBe("A-root");
      for (const number of [1, 2, 3])
        await saveChild(first, `A-c${String(number)}`, number, { root: "A-root" });
      // the root still works: its children wait for it to wait for them
      expect(await claimChild(second)).toBeUndefined();
      expect(await markRoot(first, "A-root", true)).toBe(true);

      expect(await claimChild(second)).toBe("A-c1");
      expect(await claimChild(first)).toBeUndefined();
      await saveChild(first, "A-deep", 9, { root: "A-root", parent: "A-c1", depth: 3 });
      expect(await markChild(second, "A-c1", true)).toBe(true);
      expect(await claimChild(first)).toBe("A-deep");
      expect(await claimChild(second)).toBeUndefined();
      expect(await claimRoot(second)).toBeUndefined();
      expect(await endChild(first, "A-deep")).toBe(true);
      expect(await markChild(second, "A-c1", false, 2)).toBe(true);
      expect(await claimChild(first)).toBeUndefined();
      expect(await endChild(second, "A-c1")).toBe(true);
      for (const id of ["A-c2", "A-c3"]) {
        expect(await claimChild(first)).toBe(id);
        expect(await endChild(first, id)).toBe(true);
      }

      expect(await markRoot(first, "A-root", false, 2)).toBe(true);
      expect(await claimRoot(second)).toBeUndefined();
      expect(await endRoot(first, "A-root")).toBe(true);
      expect(await claimRoot(second)).toBe("A-next");
    },
  },
];

/** The tenants the metric counts. */
const COUNT_CASES: readonly ContractCase<TenantCapStores>[] = [
  {
    name: "tenant cap (#1616): countActiveTenants counts each tenant once over both queues, while it has a row queued or running",
    probe: {
      name: "RootExecutionQueueRepository.countActiveTenants",
      isPresent: ({ rootQueue, childQueue }) =>
        rootQueue.countActiveTenants !== undefined && childQueue.countActiveTenants !== undefined,
      without:
        "how many tenants have a row queued or running (agboss.cluster.queue.tenants_active)",
    },
    run: async ({ first, second }) => {
      const counted = async () => [
        await neededOf("countActiveTenants", second.rootQueue.countActiveTenants?.()),
        await neededOf("countActiveTenants", second.childQueue.countActiveTenants?.()),
      ];
      expect(await counted()).toEqual([0, 0]);
      await saveRoot(first, "A-root", 0);
      await saveChild(first, "A-child", 1, { root: "gone" });
      await saveChild(first, "B-child", 2, { root: "gone", tenant: "B" });
      expect(await counted()).toEqual([2, 2]);

      expect(await claimRoot(first, ROUND_ROBIN)).toBe("A-root");
      expect(await counted()).toEqual([2, 2]);
      expect(await endRoot(first, "A-root", ExecutionRecordStatus.Paused)).toBe(true);
      expect(await claimChild(first, { ...ROUND_ROBIN, excludeTenantIds: ["B"] })).toBe("A-child");
      expect(await endChild(first, "A-child")).toBe(true);
      expect(await counted()).toEqual([1, 1]);
    },
  },
];

/** Every case of the suite below. */
export const TENANT_CAP_CASES = [...SHARED_CASES, ...COUNT_CASES, ...tenantCapLeaseCases()];

/**
 * The cap and the virtual time the two queues of one backing store share (#1616), standalone as the queues' own fairness contracts: a
 * target gives each instance's stores as `{ rootQueue, childQueue, leases }`, over one backing store.
 */
export function tenantCapContract(target: ContractTarget<TenantCapStores>): void {
  registerContract(
    "tenant cap contract",
    target,
    [{ cases: TENANT_CAP_CASES }],
    async ({ rootQueue, childQueue }) => {
      await Promise.all([rootQueue.ping(), childQueue.ping()]);
    },
  );
}
