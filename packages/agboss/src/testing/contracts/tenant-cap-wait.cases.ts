import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { hours, seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { cappedAt } from "./queue-fairness-subject.js";
import { LEASES, acquired, leasesOf } from "./tenant-cap-leases.js";
import {
  claimChild,
  claimRoot,
  endRoot,
  markRoot,
  saveChild,
  saveRoot,
  type TenantCapStores,
} from "./tenant-cap-subject.js";

/** #1616: a run that waits for its remote children, and a claimed row without a lease, as the leases beside them say. */

/** `A-1` claimed, paused, answered and resumed: its row says `paused` while a new lease moves it. */
async function resumedRoot(stores: TenantCapStores): Promise<number> {
  await saveRoot(stores, "A-1", 0);
  expect(await claimRoot(stores)).toBe("A-1");
  const run = await acquired(stores, "A-1");
  expect(await endRoot(stores, "A-1", ExecutionRecordStatus.Paused)).toBe(true);
  await leasesOf(stores).release(run);
  return (await acquired(stores, "A-1")).token;
}

const CASES: readonly ContractCase<TenantCapStores>[] = [
  {
    name: "tenant cap (#1616): a resumed root that waits for its remote child leaves it the place, though its row says paused",
    probe: LEASES,
    run: async ({ first, second }) => {
      const token = await resumedRoot(first);
      await saveChild(first, "A-child", 1, { root: "A-1" });
      expect(await claimChild(second)).toBeUndefined();

      expect(await markRoot(first, "A-1", true, token)).toBe(true);
      expect(await claimChild(second)).toBe("A-child");
    },
  },
  {
    name: "tenant cap (#1616): a run that paused while it was marked as waiting is at work when an answer resumes it",
    probe: LEASES,
    run: async ({ first, second }) => {
      await saveRoot(first, "A-1", 0);
      await saveRoot(first, "A-2", 1);
      expect(await claimRoot(first)).toBe("A-1");
      const run = await acquired(first, "A-1");
      expect(await markRoot(first, "A-1", true, run.token)).toBe(true);
      expect(await endRoot(first, "A-1", ExecutionRecordStatus.Paused)).toBe(true);
      await leasesOf(first).release(run);

      await acquired(first, "A-1");
      expect(await claimRoot(second)).toBeUndefined();
    },
  },
  {
    name: "tenant cap (#1616): a mark of a holder whose lease another one took changes nothing, before the next holder made any",
    probe: LEASES,
    run: async ({ clock, first, second }) => {
      await saveRoot(first, "A-1", 0);
      await saveRoot(first, "A-2", 1);
      expect(await claimRoot(first)).toBe("A-1");
      const dead = await acquired(first, "A-1");
      await clock.advance(seconds(31));
      const next = await acquired(second, "A-1");
      expect(next.token).toBeGreaterThan(dead.token);

      expect(await markRoot(first, "A-1", true, dead.token)).toBe(false);
      expect(await claimRoot(second)).toBeUndefined();
      expect(await markRoot(second, "A-1", true, next.token)).toBe(true);
      expect(await claimRoot(second)).toBe("A-2");
    },
  },
  {
    name: "tenant cap (#1616): a mark that lands after its holder released the lease changes nothing for the next one",
    probe: LEASES,
    run: async ({ first, second }) => {
      await saveRoot(first, "A-1", 0);
      await saveRoot(first, "A-2", 1);
      expect(await claimRoot(first)).toBe("A-1");
      const run = await acquired(first, "A-1");
      expect(await endRoot(first, "A-1", ExecutionRecordStatus.Paused)).toBe(true);
      await leasesOf(first).release(run);

      expect(await markRoot(first, "A-1", true, run.token)).toBe(false);
      await acquired(first, "A-1");
      expect(await claimRoot(second)).toBeUndefined();
    },
  },
  {
    name: "tenant cap (#1616): a claimed row whose worker died before it took the lease frees its place 30 seconds after the claim, unless the leases are elsewhere",
    probe: LEASES,
    run: async ({ clock, first, second }) => {
      await saveChild(first, "A-child", 0, { root: "gone" });
      await saveRoot(first, "A-1", 1);
      expect(await claimChild(first)).toBe("A-child");
      await clock.advance(seconds(29));
      expect(await claimRoot(second)).toBeUndefined();

      await clock.advance(hours(1));
      expect(await claimRoot(second, { ...cappedAt(1), areLeasesElsewhere: true })).toBeUndefined();
      expect(await claimRoot(second)).toBe("A-1");
    },
  },
];

/** Every case of a run that waits, and of a claim without a lease. */
export const tenantCapWaitCases = (): readonly ContractCase<TenantCapStores>[] => CASES;
