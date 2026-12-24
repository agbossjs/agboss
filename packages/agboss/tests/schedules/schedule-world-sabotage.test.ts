/**
 * #1615: the random search over the crash cases (`schedule-world-search.test.ts`) finds each safeguard of a fire that is taken away.
 * The first seed that shows it is enough; none within the range says that the search proves nothing about it.
 */
import { describe, expect, it } from "vitest";
import { drawsOf } from "../app/support/root-queue-search-stores.js";
import { WorldTrial, type TrialKind } from "./support/firing-world-search.js";
import type { FiringWorld } from "./support/firing-world.js";

const SEEDS = 400;

type Sabotage = (world: FiringWorld) => void;

const SABOTAGES: readonly (readonly [string, TrialKind, RegExp, Sabotage])[] = [
  [
    "the retention sweeps the row of an open reservation",
    "changing",
    /started twice/,
    ({ stores }) => {
      stores.schedules.findReservedRoots = () => Promise.resolve([]);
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
    ({ stores: { queue } }) => {
      const real = queue.enqueue.bind(queue);
      queue.enqueue = (root) => real({ ...root, enqueueUntil: undefined });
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
