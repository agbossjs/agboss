import { expect } from "vitest";
import { minutes } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { ROUND_ROBIN } from "./queue-fairness-subject.js";
import {
  claimChild,
  claimRoot,
  saveChild,
  saveRoot,
  type TenantCapStores,
} from "./tenant-cap-subject.js";

/**
 * #1616: each level — the root queue, and each depth of the child queue — shares its claims by itself: a virtual time `V`, a sum `W` and a
 * virtual time per tenant of its own. With one `V` for all of them the claims of one level lift it past a tenant another level just charged:
 * that one is level again, its rows are older, and the level is first come, first served.
 */

/** The root claims at which `B` is served, of `count`, with one child claim of tenant `C` before each. */
async function rootTurnsOfB(stores: TenantCapStores, count: number): Promise<string> {
  const turns: number[] = [];
  for (let claim = 1; claim <= count; claim += 1) {
    await saveChild(stores, `C-${String(claim)}`, claim, { root: "gone", tenant: "C" });
    expect(await claimChild(stores, ROUND_ROBIN)).toBe(`C-${String(claim)}`);
    if ((await claimRoot(stores, ROUND_ROBIN))?.startsWith("B-") === true) turns.push(claim);
  }
  return turns.join(" ");
}

/** One of the two queues, as the cases that hold for both fill it and claim from it. */
interface LevelRows {
  /** Shown in the case's name: "root". */
  readonly kind: "child" | "root";
  /** The other queue's, shown in the case's name. */
  readonly others: string;
  readonly save: (
    stores: TenantCapStores,
    id: string,
    at: number,
    tenant: string,
  ) => Promise<unknown>;
  readonly claim: typeof claimRoot;
}

const ROOTS: LevelRows = { kind: "root", others: "children", save: saveRoot, claim: claimRoot };
const CHILDREN: LevelRows = {
  kind: "child",
  others: "roots",
  save: (stores, id, at, tenant) => saveChild(stores, id, at, { root: "gone", tenant }),
  claim: claimChild,
};

/** The other queue's rows are no part of `W`. */
const shareCase = (rows: LevelRows, other: LevelRows): ContractCase<TenantCapStores> => ({
  name: `tenant cap (#1616): the ${rows.others} that wait share none of the claims of the ${rows.kind} queue`,
  run: async ({ first }) => {
    for (const tenant of ["X", "Y", "Z"]) await other.save(first, `${tenant}-1`, 0, tenant);
    for (let number = 1; number <= 20; number += 1)
      await rows.save(first, `A-${String(number)}`, number, "A");
    const turns: number[] = [];

    for (let claim = 1; claim <= 40; claim += 1) {
      await rows.save(first, `N-${String(claim)}`, 100 + claim, `new-${String(claim)}`);
      if ((await rows.claim(first, ROUND_ROBIN))?.startsWith("A-") === true) turns.push(claim);
    }

    // the turns of a store with nothing in the other queue
    expect(turns).toEqual([1, 4, 8, 13, 19, 26, 34]);
  },
});

/** A level's virtual time and its tenants' go together: a tenant left ahead of a `V` that begins at 0 again would wait until it is there. */
const retentionCase = (rows: LevelRows): ContractCase<TenantCapStores> => ({
  name: `tenant cap (#1616): the retention that ends an idle level of the ${rows.kind} queue takes its tenants too: all start level again`,
  run: async ({ clock, first }) => {
    for (const number of [1, 2, 3, 4, 5]) {
      await rows.save(first, `A-${String(number)}`, number, "A");
      expect(await rows.claim(first, ROUND_ROBIN)).toBe(`A-${String(number)}`);
    }
    await clock.advance(minutes(1));
    await first.rootQueue.deleteExpiredBefore(clock.now());
    for (const [index, id] of ["A-6", "A-7", "A-8", "B-1", "B-2", "B-3"].entries())
      await rows.save(first, id, 10 + index, id.slice(0, 1));

    const claimed: (string | undefined)[] = [];
    for (let claim = 1; claim <= 6; claim += 1) claimed.push(await rows.claim(first, ROUND_ROBIN));

    expect(claimed.join(" ")).toBe("A-6 B-1 A-7 B-2 A-8 B-3");
  },
});

const CASES: readonly ContractCase<TenantCapStores>[] = [
  shareCase(ROOTS, CHILDREN),
  shareCase(CHILDREN, ROOTS),
  retentionCase(ROOTS),
  retentionCase(CHILDREN),
  {
    name: "tenant cap (#1616): claims among the children leave the turns among the roots as they are",
    run: async ({ first }) => {
      for (let number = 1; number <= 20; number += 1)
        await saveRoot(first, `A-${String(number)}`, number);
      for (let number = 1; number <= 5; number += 1)
        await saveRoot(first, `B-${String(number)}`, 100 + number, "B");

      expect(await rootTurnsOfB(first, 25)).toBe("2 4 6 8 10");
    },
  },
  {
    name: "tenant cap (#1616): a turn in one queue costs a tenant none in the other",
    run: async ({ first }) => {
      for (const [index, tenant] of ["A", "B"].entries()) {
        await saveRoot(first, `${tenant}-root`, index, tenant);
        await saveRoot(first, `${tenant}-root-2`, 10 + index, tenant);
        await saveChild(first, `${tenant}-child`, index, { root: "gone", tenant });
        await saveChild(first, `${tenant}-child-2`, 10 + index, { root: "gone", tenant });
      }

      // A had its turn among the roots, B did not: among the children A still waits the longest
      expect(await claimRoot(first, ROUND_ROBIN)).toBe("A-root");
      expect(await claimChild(first, ROUND_ROBIN)).toBe("A-child");
      expect(await claimRoot(first, ROUND_ROBIN)).toBe("B-root");
      expect(await claimChild(first, ROUND_ROBIN)).toBe("B-child");
    },
  },
];

/** Every case of the levels. */
export const tenantCapLevelCases = (): readonly ContractCase<TenantCapStores>[] => CASES;
