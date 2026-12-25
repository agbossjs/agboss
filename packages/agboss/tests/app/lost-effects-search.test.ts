/**
 * #1850 — a seeded random search over the ends of trees with payments at any depth: in process and queued children, joins that
 * fail, a cancel, one or two instances lost, refunds refused. One rule is checked: every payment that went through was
 * refunded, or was kept on purpose, or stands named in a hold or in the failure of its tree.
 *
 * A failure names its seed: `LOST_EFFECTS_SEED=<seed>` runs that one alone (or `1,2,3`), `LOST_EFFECTS_FROM` and `LOST_EFFECTS_TRIALS`
 * search another range.
 *
 * Left out until #1852: a step in the process of its parent, deaf to its abort for longer than `compensationTimeout`, whose
 * process is lost after that. Such a step ends here as soon as it is aborted; one in a worker's process may go on.
 */
import { describe, expect } from "vitest";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import { FuzzRng } from "../../src/testing/fuzz/fuzz-rng.js";
import {
  searchApplicationOf,
  world,
  type Attempt,
  type Tree,
} from "./fixtures/lost-effects-search.workflow.js";
import { nameOf, trialOf, type Trial } from "./support/lost-effects-trial.js";

const { LOST_EFFECTS_SEED, LOST_EFFECTS_FROM, LOST_EFFECTS_TRIALS } = process.env;

/**
 * Trees the search found a lost payment in, each by another way; run with the first ones, and as they were found: with the
 * instances in one process. Every other life has a process for each instance, as an application has.
 */
const FOUND: readonly number[] = [
  // a step told to stop, its error written like a failure's, then its worker lost
  ...[40, 1265],
  // a queued child whose flow took the failure of the step run again, or went on without a branch never run again
  ...[1152, 1256],
  // a refund that failed for a child given up, and the tree went on to its finish
  1029,
  // a step of the root's own process, its instance lost
  1074,
  // cancelled after the root had reached its finish, which had kept its own payment
  5143,
];

/** How much of the framework's log a failing life shows. */
const LOG_LINES = 60;

function seeds(): readonly number[] {
  if (LOST_EFFECTS_SEED !== undefined) return LOST_EFFECTS_SEED.split(",").map(Number);
  const from = Number(LOST_EFFECTS_FROM ?? 1);
  const range = Array.from({ length: Number(LOST_EFFECTS_TRIALS ?? 20) }, (_, nth) => from + nth);
  return LOST_EFFECTS_FROM === undefined ? [...range, ...FOUND] : range;
}

/** Whether a payment nobody refunded is accounted for: named in a hold, or its refund's refusal failed the tree. */
const isTold = (key: string, { action, executionId }: Attempt, { named, status }: Trial): boolean =>
  named.has(nameOf(executionId, action)) || (status === "failed" && world.refused.has(key));

/** Whether the tree finished with the payment in it: no join above it gave it up. */
function isKeptBy(tree: Tree, { status, failed }: Trial, action: string): boolean {
  const { under = [] } = tree.payments.find((payment) => payment.action === action) ?? {};
  return status === "finished" && !under.some((join) => failed.has(join));
}

/** What is wrong with where one payment's money is. */
function problemOf(tree: Tree, trial: Trial, key: string, attempt: Attempt): string | undefined {
  const { status } = trial;
  const { action, executionId } = attempt;
  const refunds = world.refunds.get(key)?.size ?? 0;
  const isKept = isKeptBy(tree, trial, action);
  const paid = `${action} of ${executionId} was paid`;
  if (refunds > 1) return `${paid} and refunded ${String(refunds)} times`;
  if (refunds === 1 && isKept) return `${paid}, its flow went on, and it was refunded`;
  if (refunds === 1 || isKept || isTold(key, attempt, trial)) return undefined;
  return `${paid}, and the tree ${status} without a word`;
}

/** What is wrong with where the money is. */
function problemsOf(tree: Tree, trial: Trial): readonly string[] {
  if (!["finished", "failed", "cancelled"].includes(trial.status))
    return [`the tree is neither over nor held: ${trial.status}`];
  return [...world.paid]
    .map(([key, attempt]) => problemOf(tree, trial, key, attempt))
    .filter((problem) => problem !== undefined);
}

describe("#1850: whatever is paid is refunded, kept or named", () => {
  for (const seed of seeds()) {
    const rng = new FuzzRng(seed);
    const { application, ...tree } = searchApplicationOf(rng.fork("tree"));
    testWith(application, { instances: 4, concurrency: TestConcurrency.Real })(
      `seed ${String(seed)}`,
      async ({ apps, clock, leases }) => {
        resetLogged();
        const trial = await trialOf(rng.fork("life"), tree, {
          ...{ apps, clock, leases },
          isOneProcess: FOUND.includes(seed),
        });

        const problems = problemsOf(tree, trial);
        const log = logged.slice(-LOG_LINES).map(({ code, message }) => `${code}: ${message}`);
        const lines = [`LOST_EFFECTS_SEED=${String(seed)}`, ...trial.story, ...log];
        const story = `\n${lines.join("\n")}`;
        expect(problems, problems.length === 0 ? "" : story).toEqual([]);
      },
    );
  }
});
