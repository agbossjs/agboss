/**
 * #1609, PR review r3: a seeded random search over the interleavings of `app.enqueue` — two callers, a cancel, an owner's erasure,
 * two workers, lost, late and refused store answers. An accepted root runs or ends visibly, no root and no refused call's retry
 * runs twice, nothing of an erased root comes back, a cancel answered as done holds. In-memory stores and SQLite.
 *
 * A failure names its seed. `ENQUEUE_SEARCH_SEED=<seed>` runs that one alone; `ENQUEUE_SEARCH_FROM` and `ENQUEUE_SEARCH_TRIALS`
 * search another range (per store). A seed fixes every draw, not the turn on which the sealing of a payload (a thread of the
 * runtime) comes back: a rare interleaving may need its seed run more than once.
 */
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { testWith } from "../../src/testing/index.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import { problemsOf } from "./support/root-queue-search-problems.js";
import { trialOf } from "./support/root-queue-search-trial.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "search-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "search-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const { ENQUEUE_SEARCH_SEED, ENQUEUE_SEARCH_FROM, ENQUEUE_SEARCH_TRIALS } = process.env;

/** Seeds that run a refused root beside its retry when the look for its row (`landedRow`, review r3 S2) is taken out. */
const FOUND = [1_197, 1_323, 1_433, 1_434, 1_464, 1_516, 1_579];

/** The seeds of a run: the ones that found something, and a bounded range. */
function seeds(): readonly number[] {
  if (ENQUEUE_SEARCH_SEED !== undefined) return [Number(ENQUEUE_SEARCH_SEED)];
  const from = Number(ENQUEUE_SEARCH_FROM ?? 1);
  const range = Array.from(
    { length: Number(ENQUEUE_SEARCH_TRIALS ?? 15) },
    (_, trial) => from + trial,
  );
  return ENQUEUE_SEARCH_FROM === undefined ? [...FOUND, ...range] : range;
}

const INSTANCES = [
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Api },
  { role: ExecutionRole.Worker },
  { role: ExecutionRole.Worker },
] as const;

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: random interleavings of app.enqueue (${storage})`, () => {
    for (const seed of seeds())
      testWith(sealedJobSearchApplication(storage), { storage: "listed", instances: INSTANCES })(
        `seed ${String(seed)}`,
        async ({ apps, clock, mockModel }) => {
          const trial = await trialOf(seed, { apps, clock, mockModel });
          const [ingress] = apps;
          if (ingress === undefined) throw new Error("a trial has an ingress");

          const problems = await problemsOf(ingress, trial);

          const story = `\nENQUEUE_SEARCH_SEED=${String(seed)} (${storage})\n${trial.stores.log.join("\n")}`;
          expect(problems, problems.length === 0 ? "" : story).toEqual([]);
        },
      );
  });
