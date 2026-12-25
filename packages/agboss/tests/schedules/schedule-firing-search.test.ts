/**
 * #1615 AC1, AC2: a seeded random search over the crashes and interleavings of a fire. Three workers, their clocks apart, over one
 * set of stores, in memory and on SQLite; every call on the way of a fire may be refused, lose its answer, land late or stall past its claim;
 * outages, runs that last, pauses and an erasure in between. One slot starts one execution, no slot vanishes unsaid, a slot
 * given up never runs, and once the faults end the schedule is alive.
 *
 * A failure names its seed. `FIRING_SEARCH_SEED=<seed>` runs that one alone, `FIRING_SEARCH_TRIALS` times over; `FIRING_SEARCH_FROM` and `FIRING_SEARCH_TRIALS`
 * search another range (per store). A seed fixes the draws, not at which turn of the event loop a call is made: the first trial of a
 * process, whose modules still load, is another one than the same seed later. Its story is kept in `.artifacts/schedule-search/`, a file a failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { drawsOf } from "../app/support/root-queue-search-stores.js";
import { RecordingLogger, resetLogged } from "../helpers/log.js";
import { resetRuns, scheduledApplication, scheduleWith } from "./fixtures/firing.application.js";
import { firingProblemsOf } from "./support/firing-search-problems.js";
import { FAULTS, reached } from "./support/firing-search-stores.js";
import { toldStory } from "./support/search-story.js";
import { firingTrialOf, policiesOf, workersOf } from "./support/firing-search-trial.js";

beforeEach(() => {
  resetRuns();
  resetLogged();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const { FIRING_SEARCH_SEED, FIRING_SEARCH_FROM, FIRING_SEARCH_TRIALS, FIRING_SEARCH_KEEP } =
  process.env;

function seeds(): readonly number[] {
  if (FIRING_SEARCH_SEED !== undefined)
    return Array.from({ length: Number(FIRING_SEARCH_TRIALS ?? 1) }, () =>
      Number(FIRING_SEARCH_SEED),
    );
  const from = Number(FIRING_SEARCH_FROM ?? 1);
  return Array.from({ length: Number(FIRING_SEARCH_TRIALS ?? 25) }, (_, trial) => from + trial);
}

/**
 * A seed is hours of virtual time in thousands of turns: how long that takes says how busy the machine is, nothing of the schedule.
 * Given to each test: vitest's `test.extend`, so `testWith` too, does not take over the limit of a `describe`.
 */
const TRIAL_LIMIT = 300_000;

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1615: random crashes and interleavings of a schedule's fires (${storage})`, () => {
    for (const seed of seeds()) {
      const draws = drawsOf(seed);
      const policies = policiesOf(draws);
      testWith(scheduledApplication(storage, [scheduleWith(policies)], [RecordingLogger]), {
        storage: "listed",
        instances: workersOf(draws),
      })(`seed ${String(seed)}`, { timeout: TRIAL_LIMIT }, async ({ apps, clock, signal }) => {
        const name = `FIRING_SEARCH_SEED=${String(seed)} (${storage}) ${JSON.stringify(policies)}`;
        const trial = await firingTrialOf(draws, { apps, clock, signal }).catch(
          (error: unknown) => {
            // given up at its limit: the records are the next test's by now, a story of them would be false
            signal.throwIfAborted();
            throw new Error(toldStory(name, [String(error)], []));
          },
        );
        const [app] = apps;
        if (app === undefined) throw new Error("a trial runs three instances");

        signal.throwIfAborted();
        const problems = await firingProblemsOf(app, trial, policies);
        signal.throwIfAborted();

        const story = problems.length === 0 ? "" : toldStory(name, problems, trial.stores.story);
        if (FIRING_SEARCH_KEEP !== undefined)
          toldStory(`kept ${name}`, problems, trial.stores.story);
        expect(problems, story).toEqual([]);
      });
    }
  });

describe("#1615: what the random search reached", () => {
  it.skipIf(FIRING_SEARCH_SEED !== undefined)(
    "every fault of every call of a fire, a lost claim, a slot given up, a root queued before",
    () => {
      const faults = ["claimDue", "reserveFire", "enqueue", "commitEvaluation"].flatMap((op) =>
        FAULTS.map((fault) => `${fault} ${op}`),
      );
      const outcomes = [
        "reserveFire: claim-lost",
        "commitEvaluation: claim-lost",
        "commitEvaluation: committed, given up",
        "enqueue: replayed",
      ];
      expect([...faults, ...outcomes].filter((one) => !reached.has(one))).toEqual([]);
    },
  );
});
