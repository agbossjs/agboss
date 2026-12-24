import { expect } from "vitest";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { HoldsData } from "../../infrastructure/tree-data-probe.js";
import type { ContractCase } from "./define.js";
import {
  TENANT,
  collect,
  endedTree,
  leasesSwept,
  nothingHeld,
  ownersTrees,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * Two collections of one tree overlapping (#1689 security review): two instances' sweeps both mark the tree, and while one
 * asks its stores the other settles — removes the row, calls the collection off, or fails. Whatever the order, the tree is
 * never lost: either its fence row stays (an erasure by its owner finds it) or it went and the tree stays collected (no
 * listing shows it again as a tree no key names). A sweep lifts only the mark it set itself.
 */

const tenantsTrees = async (store: ExecutionLeaseRepository): Promise<string[]> =>
  rootsOf(
    (await store.treesOfScope({ kind: ErasureKind.Tenant, tenantId: TENANT }, { limit: 50 })).items,
  );

/** The tree is either still found by its owner, or gone and still collected — never neither. */
async function expectNotLost({ first, second }: Instances, root: string): Promise<void> {
  const owned = await ownersTrees(second, `owner-of-${root}`);
  const listed = await tenantsTrees(first);
  expect(owned.length > 0 || !listed.includes(root)).toBe(true);
}

/** The first instance's collection, the second's run while the first asks its stores, which then answer "nothing". */
async function overlapped(
  instances: Instances,
  inner: HoldsData,
): Promise<{ readonly outer: string[]; readonly inner: unknown }> {
  const { clock, first, second } = instances;
  let innerOutcome: unknown;
  const outer = await collect(first, clock.now(), 10, async () => {
    innerOutcome = await collect(second, clock.now(), 10, inner).then(
      (trees) => rootsOf(trees),
      (error: unknown) => error,
    );
    return false;
  });
  return { outer: rootsOf(outer), inner: innerOutcome };
}

export const LEASE_FENCE_GC_OVERLAP_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689 overlap: a second sweep that calls the collection off while the first asks its stores — the first removes nothing, the row stays",
    run: async (instances: Instances): Promise<void> => {
      await endedTree(instances.first, "off-inside");
      await leasesSwept(instances);

      const { outer, inner } = await overlapped(instances, () => Promise.resolve(true));

      expect(inner).toEqual([]);
      expect(outer).toEqual([]);
      expect(await ownersTrees(instances.second, "owner-of-off-inside")).toEqual(["off-inside"]);
    },
  },
  {
    name: "#1689 overlap: a second sweep that removes the row while the first asks its stores — the first lifts no mark, the tree stays collected",
    run: async (instances: Instances): Promise<void> => {
      await endedTree(instances.first, "gone-inside");
      await leasesSwept(instances);

      const { outer, inner } = await overlapped(instances, nothingHeld);

      expect([...outer, ...(inner as string[])]).toEqual(["gone-inside"]);
      expect(await tenantsTrees(instances.first)).toEqual([]);
      await expectNotLost(instances, "gone-inside");
    },
  },
  {
    name: "#1689 overlap: a second sweep whose stores fail while the first asks its own — the tree is never lost",
    run: async (instances: Instances): Promise<void> => {
      await endedTree(instances.first, "failed-inside");
      await leasesSwept(instances);

      const { inner } = await overlapped(instances, () =>
        Promise.reject(new Error("a store failed")),
      );

      expect(inner).toBeInstanceOf(Error);
      await expectNotLost(instances, "failed-inside");
    },
  },
];
