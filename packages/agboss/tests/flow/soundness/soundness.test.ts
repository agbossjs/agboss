import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { evaluate, type EvaluateOptions, type Evaluation } from "./evaluate.js";
import { programOf, tapeArbitrary } from "./generate.js";
import { minimise } from "./minimise.js";
import { CONSTRUCTS, type Construct, type Program } from "./program.js";

/**
 * #1456: the flow analyser against a reference interpreter and the real runtime, on generated programs.
 *
 *   SOUNDNESS_SEEDS   seeds, comma separated   (default: two fixed ones — what every PR runs)
 *   SOUNDNESS_RUNS    programs per seed        (default 60; the nightly run takes 1000 and a fresh seed)
 *   SOUNDNESS_RUNTIME scripts of an accepted program the real runtime also runs (default 2)
 *   SOUNDNESS_ONLY    replay: only the program of this index of the seed
 *   SOUNDNESS_STRICT  1: also check the worst case on a join's failure path (open finding F1, see evaluate.ts)
 *
 * A failing program is shrunk and printed with the command that replays it.
 */

const SEEDS = (process.env.SOUNDNESS_SEEDS ?? "1456,20261204").split(",").map(Number);
const RUNS = Number(process.env.SOUNDNESS_RUNS ?? 60);
const RUNTIME = Number(process.env.SOUNDNESS_RUNTIME ?? 2);
const ONLY =
  process.env.SOUNDNESS_ONLY === undefined ? undefined : Number(process.env.SOUNDNESS_ONLY);

const OPTIONS: EvaluateOptions = {
  runtimeScripts: RUNTIME,
  strictJoinErrorSteps: process.env.SOUNDNESS_STRICT === "1",
};

/** The kind of a problem: its text up to the first colon-separated detail, so a shrunk program fails the same way. */
const kindOf = (problem: string): string =>
  problem.split(" under ")[0]?.split(":").slice(0, 2).join(":") ?? problem;

async function failureReport(
  seed: number,
  index: number,
  program: Program,
  first: string,
): Promise<string> {
  const kind = kindOf(first);
  const small = await minimise(program, async (candidate) => {
    try {
      return (await evaluate(candidate, { ...OPTIONS, runtimeScripts: 1 })).problems.some(
        (problem) => kindOf(problem) === kind,
      );
    } catch {
      return false;
    }
  });
  const shown = await evaluate(small, OPTIONS);
  return [
    `seed ${String(seed)}, program ${String(index)}: ${first}`,
    `minimal program: ${JSON.stringify(small)}`,
    ...shown.problems.map((problem) => `  ${problem}`),
    `replay: SOUNDNESS_SEEDS=${String(seed)} SOUNDNESS_ONLY=${String(index)} npx vitest run tests/flow/soundness/soundness.test.ts`,
  ].join("\n");
}

describe("#1456: generated programs against the interpreter and the runtime", () => {
  it(
    `accepted ⇒ safe, rejected ⇒ real, one meaning (${SEEDS.join(", ")} × ${String(RUNS)})`,
    { timeout: 600_000 },
    async () => {
      const reports: string[] = [];
      const used = new Map<Construct, number>(CONSTRUCTS.map((one) => [one, 0]));
      const verdicts = { accepted: 0, "rejected-data": 0, "rejected-other": 0 };
      let runtimeRuns = 0;
      let total = 0;
      for (const seed of SEEDS) {
        const tapes = fc.sample(tapeArbitrary, { seed, numRuns: RUNS });
        for (const [index, tape] of tapes.entries()) {
          if (ONLY !== undefined && index !== ONLY) continue;
          const program = programOf(tape, `g${String(seed)}x${String(index)}`);
          const result: Evaluation = await evaluate(program, OPTIONS);
          total += 1;
          verdicts[result.verdict] += 1;
          runtimeRuns += result.runtimeRuns;
          for (const one of result.constructs) used.set(one, (used.get(one) ?? 0) + 1);
          const [first] = result.problems;
          if (first !== undefined) reports.push(await failureReport(seed, index, program, first));
        }
      }
      const report = CONSTRUCTS.map((one) => `${one}: ${String(used.get(one))}`).join(", ");
      process.stdout.write(
        `#1456 ${String(total)} programs (${JSON.stringify(verdicts)}), ${String(runtimeRuns)} runs in the runtime\nconstructs: ${report}\n`,
      );
      expect(reports.join("\n\n")).toBe("");
      if (ONLY === undefined) {
        // AC3: a construct no generated program used fails the job
        expect(CONSTRUCTS.filter((one) => (used.get(one) ?? 0) === 0)).toEqual([]);
        // a generator that makes no accepted program checks nothing about the runtime
        expect(verdicts.accepted).toBeGreaterThan(total / 10);
      }
    },
  );
});
