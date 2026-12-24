import { expect } from "vitest";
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

const CASES: readonly ContractCase<TenantCapStores>[] = [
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
