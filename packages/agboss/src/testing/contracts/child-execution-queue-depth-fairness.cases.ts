import { expect } from "vitest";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { ROUND_ROBIN } from "./queue-fairness-subject.js";
import { queuedChild } from "./queued-child.js";

/** #1616: each depth of the child queue shares its claims by itself: its virtual times and `W` are its own. */

const START = Date.parse("2026-01-05T09:00:00Z");

type Store = ChildExecutionQueueRepository;

/** Saves `count` children of `tenant` at `depth`, `A-1` …, a millisecond apart from `from` on. */
async function fill(
  store: Store,
  tenant: string,
  { count, from, depth }: { readonly count: number; readonly from: number; readonly depth: number },
): Promise<void> {
  for (let number = 1; number <= count; number += 1)
    await store.saveIfAbsent(
      queuedChild(`${tenant}-${String(number)}`, {
        tenantId: tenant,
        depth,
        queuedAt: new Date(START + from + number),
      }),
    );
}

const claimedTenant = async (store: Store): Promise<string | undefined> =>
  (await store.claimFirstByStatusQueuedOrderByDepthDesc(undefined, ROUND_ROBIN))?.tenantId;

const CASES: readonly ContractCase<Store>[] = [
  {
    name: "fair claim (#1616): claims of deeper children leave the turns at a depth as they are",
    run: async ({ first }) => {
      await fill(first, "A", { count: 20, from: 0, depth: 2 });
      await fill(first, "B", { count: 5, from: 100, depth: 2 });
      const turns: number[] = [];

      for (let claim = 1; claim <= 25; claim += 1) {
        await first.saveIfAbsent(queuedChild(`C-${String(claim)}`, { tenantId: "C", depth: 3 }));
        expect(await claimedTenant(first)).toBe("C");
        if ((await claimedTenant(first)) === "B") turns.push(claim);
      }

      expect(turns).toEqual([2, 4, 6, 8, 10]);
    },
  },
  {
    name: "fair claim (#1616): only the tenants that wait at a depth share its claims",
    run: async ({ first }) => {
      for (const tenant of ["X", "Y", "Z"])
        await fill(first, tenant, { count: 1, from: 0, depth: 2 });
      await fill(first, "A", { count: 20, from: 0, depth: 3 });
      const turns: number[] = [];

      for (let claim = 1; claim <= 40; claim += 1) {
        await fill(first, `new-${String(claim)}`, { count: 1, from: 100 + claim, depth: 3 });
        if ((await claimedTenant(first)) === "A") turns.push(claim);
      }

      // the turns of a queue without the three
      expect(turns).toEqual([1, 4, 8, 13, 19, 26, 34]);
    },
  },
];

/** Every case of the depths. */
export const childDepthFairnessCases = (): readonly ContractCase<Store>[] => CASES;
