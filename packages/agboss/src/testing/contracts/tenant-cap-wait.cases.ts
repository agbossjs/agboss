import { expect } from "vitest";
import { hours, seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { cappedAt } from "./queue-fairness-subject.js";
import { LEASES, acquired, leasesOf } from "./tenant-cap-leases.js";
import {
  CAPPED_RUNS,
  claimChild,
  claimRoot,
  saveChild,
  saveRoot,
  type CappedRuns,
  type TenantCapStores,
} from "./tenant-cap-subject.js";

/**
 * #1616: a run that waits for its remote children, and a claimed row without a lease, as the leases beside them say. A child waits for
 * children of its own as a root does: what holds for one queue's rows is asked of both.
 */

/** `A-1` claimed, paused, answered and resumed: its row says `paused` while a new lease moves it. The token of that lease. */
async function resumed(runs: CappedRuns, stores: TenantCapStores): Promise<number> {
  await runs.save(stores, "A-1", 0);
  expect(await runs.claim(stores)).toBe("A-1");
  const run = await acquired(stores, "A-1");
  expect(await runs.pause(stores, "A-1")).toBe(true);
  await leasesOf(stores).release(run);
  return (await acquired(stores, "A-1")).token;
}

/** The cases of a run of one queue that waits and pauses. */
const waitCasesOf = (runs: CappedRuns): readonly ContractCase<TenantCapStores>[] => [
  {
    name: `tenant cap (#1616): a resumed ${runs.kind} that waits for its remote child leaves it the place, though its row says paused`,
    probe: LEASES,
    run: async ({ first, second }) => {
      const token = await resumed(runs, first);
      await saveChild(first, "A-child", 1, { root: "A-1", depth: 3 });
      expect(await claimChild(second)).toBeUndefined();

      expect(await runs.mark(first, "A-1", true, token)).toBe(true);
      expect(await claimChild(second)).toBe("A-child");
    },
  },
  {
    name: `tenant cap (#1616): a ${runs.kind} that paused while it was marked as waiting is at work when an answer resumes it`,
    probe: LEASES,
    run: async ({ first, second }) => {
      await runs.save(first, "A-1", 0);
      await runs.save(first, "A-2", 1);
      expect(await runs.claim(first)).toBe("A-1");
      const run = await acquired(first, "A-1");
      expect(await runs.mark(first, "A-1", true, run.token)).toBe(true);
      expect(await runs.pause(first, "A-1")).toBe(true);
      await leasesOf(first).release(run);

      await acquired(first, "A-1");
      expect(await runs.claim(second)).toBeUndefined();
    },
  },
];

/** The marks of a run of one queue that land late. */
const lateMarkCasesOf = (runs: CappedRuns): readonly ContractCase<TenantCapStores>[] => [
  {
    name: `tenant cap (#1616): a mark of a ${runs.kind}'s holder whose lease another one took changes nothing, before the next holder made any`,
    probe: LEASES,
    run: async ({ clock, first, second }) => {
      await runs.save(first, "A-1", 0);
      await runs.save(first, "A-2", 1);
      expect(await runs.claim(first)).toBe("A-1");
      const dead = await acquired(first, "A-1");
      await clock.advance(seconds(31));
      const next = await acquired(second, "A-1");
      expect(next.token).toBeGreaterThan(dead.token);

      expect(await runs.mark(first, "A-1", true, dead.token)).toBe(false);
      expect(await runs.claim(second)).toBeUndefined();
      expect(await runs.mark(second, "A-1", true, next.token)).toBe(true);
      expect(await runs.claim(second)).toBe("A-2");
    },
  },
  {
    name: `tenant cap (#1616): a mark that lands after a ${runs.kind}'s holder released the lease changes nothing for the next one`,
    probe: LEASES,
    run: async ({ first, second }) => {
      await runs.save(first, "A-1", 0);
      await runs.save(first, "A-2", 1);
      expect(await runs.claim(first)).toBe("A-1");
      const run = await acquired(first, "A-1");
      expect(await runs.pause(first, "A-1")).toBe(true);
      await leasesOf(first).release(run);

      expect(await runs.mark(first, "A-1", true, run.token)).toBe(false);
      await acquired(first, "A-1");
      expect(await runs.claim(second)).toBeUndefined();
    },
  },
  {
    name: `tenant cap (#1616): a mark of before a ${runs.kind}'s pause changes nothing after it, though no lease row says so`,
    run: async ({ first }) => {
      await runs.save(first, "A-1", 0);
      expect(await runs.claim(first)).toBe("A-1");
      expect(await runs.mark(first, "A-1", false, 5)).toBe(true);
      expect(await runs.pause(first, "A-1")).toBe(true);

      expect(await runs.mark(first, "A-1", true, 4)).toBe(false);
      expect(await runs.mark(first, "A-1", true, 6)).toBe(true);
    },
  },
];

/** What a look at each queue says of the room another one's rows leave. */
const roomCasesOf = (runs: CappedRuns): readonly ContractCase<TenantCapStores>[] =>
  CAPPED_RUNS.map((working) => ({
    name: `tenant cap (#1616): hasQueuedUnderCap of the ${runs.kind} queue counts a ${working.kind} at work, and none that waits or whose worker died`,
    probe: LEASES,
    run: async ({ clock, first, second }) => {
      await working.save(first, "A-1", 0);
      expect(await working.claim(first)).toBe("A-1");
      const { token } = await acquired(first, "A-1");
      await runs.save(first, "A-2", 1);
      expect(await runs.hasRoom(second)).toBe(false);

      expect(await working.mark(first, "A-1", true, token)).toBe(true);
      expect(await runs.hasRoom(second)).toBe(true);
      expect(await working.mark(first, "A-1", false, token)).toBe(true);
      expect(await runs.hasRoom(second)).toBe(false);

      await clock.advance(seconds(31));
      expect(await runs.hasRoom(second)).toBe(true);
    },
  }));

const CASES: readonly ContractCase<TenantCapStores>[] = [
  ...CAPPED_RUNS.flatMap((runs) => [
    ...waitCasesOf(runs),
    ...lateMarkCasesOf(runs),
    ...roomCasesOf(runs),
  ]),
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
