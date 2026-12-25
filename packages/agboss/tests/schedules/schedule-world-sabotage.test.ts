/**
 * #1615: the random search over the crash cases (`schedule-world-search.test.ts`) finds each safeguard of a fire that is taken away.
 * The first seed that shows it is enough; none within the range says that the search proves nothing about it.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { ROW_SWEPT } from "../../src/infrastructure/tree-gone.js";
import { drawsOf } from "../app/support/root-queue-search-stores.js";
import { WorldTrial, type TrialKind } from "./support/firing-world-search.js";
import type { FiringWorld } from "./support/firing-world.js";

const SEEDS = 400;

type Sabotage = (world: FiringWorld) => void;

/**
 * Since #1689, `deleteExpiredBefore` also records `ROW_SWEPT` on the root's id so `enqueue` answers `ended` after the row is gone.
 * Take that second guard away too when testing a schedule safeguard that keeps a swept root from starting twice.
 */
function withoutSweptEnd(world: FiringWorld): void {
  const { queue } = world.stores;
  const database: unknown = Reflect.get(queue, "database");
  if (!(database instanceof InMemoryDatabase)) throw new Error("expected the in-memory root queue");
  const real = queue.deleteExpiredBefore.bind(queue);
  queue.deleteExpiredBefore = (cutoff, kept) => {
    const before = new Map(database.treeEnds);
    const result = real(cutoff, kept);
    for (const [key, end] of [...database.treeEnds]) {
      const earlier = before.get(key);
      if (end.endedToken !== ROW_SWEPT || earlier?.endedToken !== undefined) continue;
      if (earlier === undefined) database.treeEnds.delete(key);
      else database.treeEnds.set(key, earlier);
    }
    return result;
  };
}

const SABOTAGES: readonly (readonly [string, TrialKind, RegExp, Sabotage])[] = [
  [
    "the retention sweeps the row of an open reservation",
    "changing",
    /started twice/,
    (world) => {
      world.stores.schedules.findReservedRoots = () => Promise.resolve([]);
      withoutSweptEnd(world);
    },
  ],
  [
    "a reservation is given up without the cancel mark",
    "changing",
    /although it had been given up/,
    ({ cancelled }) => {
      cancelled.add = () => cancelled;
    },
  ],
  [
    "a reservation is given up without a word in the store",
    "changing",
    /was cancelled after/,
    ({ stores }) => {
      stores.schedules.giveUpReservation = () => Promise.resolve("given-up");
    },
  ],
  [
    "an enqueue is taken however late it comes",
    "changing",
    /started twice/,
    (world) => {
      const { queue } = world.stores;
      const real = queue.enqueue.bind(queue);
      queue.enqueue = (root) => real({ ...root, enqueueUntil: undefined });
      withoutSweptEnd(world);
    },
  ],
  [
    "a reservation does not say what its look skipped",
    "retimed",
    /slots, .* told/,
    ({ stores: { schedules } }) => {
      const real = schedules.reserveFire.bind(schedules);
      schedules.reserveFire = (claim, { slotAt, executionId }) =>
        real(claim, { slotAt, executionId });
    },
  ],
  [
    "a declaration drops the open slots at the first change of their cadence",
    "retimed",
    /at the first change/,
    ({ stores: { schedules } }) => {
      const real = schedules.declare.bind(schedules);
      schedules.declare = async (application, ...rest) => {
        const [before] = await schedules.list(application);
        const outcome = await real(application, ...rest);
        const [row] = await schedules.list(application);
        const { passedSlotAt: slotAt, passedRest } = row ?? {};
        if (row === undefined || slotAt === undefined || before?.passedSlotAt !== undefined)
          return outcome;
        const { schedule, tenantId } = row;
        return { ...outcome, dropped: [{ schedule, tenantId, slotAt, rest: passedRest }] };
      };
    },
  ],
  [
    "a slot is not reserved before its enqueue",
    "steady",
    /runs beside/,
    ({ stores }) => {
      stores.schedules.reserveFire = () => Promise.resolve({ kind: "reserved" });
    },
  ],
];

describe("#1615: the search over the crash cases", () => {
  it.each(SABOTAGES)("finds that %s", async (_name, kind, problem, sabotage) => {
    const found: string[] = [];
    for (let seed = 1; seed <= SEEDS && found.length === 0; seed += 1) {
      const trial = new WorldTrial(drawsOf(seed), kind, "in-memory");
      sabotage(trial.world);
      await trial.runs();
      found.push(...trial.problems.filter((one) => problem.test(one)));
    }
    expect(found).not.toEqual([]);
  });
});
