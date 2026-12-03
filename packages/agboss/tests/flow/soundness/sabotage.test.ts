import { describe, expect, it } from "vitest";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { evaluate } from "./evaluate.js";
import { minimise } from "./minimise.js";
import type { Program } from "./program.js";

/**
 * #1456 AC1 and AC2: the harness notices a broken analyser and a changed meaning. The analyser is
 * made to skip every `input.*` rule (as if it skipped one input on one kind of path); the interpreter is
 * made to write a failed skipped branch (as if the runtime wrote a join's value differently).
 */

/** a1 may be skipped, a3 reads it as required: `[input.missing-on-path]` after the join. */
const SKIPPED_THEN_READ: Program = {
  name: "sab",
  path: {
    steps: [
      {
        t: "par",
        branches: [
          {
            action: { id: "a1", reads: [{ slot: "m", optional: false }], writes: "1" },
            skip: true,
          },
          {
            action: { id: "a2", reads: [{ slot: "m", optional: false }], writes: "2" },
            skip: false,
          },
        ],
      },
      {
        t: "act",
        action: {
          id: "a3",
          reads: [
            { slot: "1", optional: false },
            { slot: "2", optional: false },
          ],
          writes: "3",
        },
      },
    ],
    end: { t: "finish", finish: { id: "f1", reads: "3" } },
  },
};

const LAUNCH = SKIPPED_THEN_READ.path.steps.find((step) => step.t === "par");
if (LAUNCH === undefined) throw new TypeError("the program has a launch");

/** The same launch read as optional: accepted, and the readers see what a skipped branch left. */
const SKIPPED_THEN_OPTIONAL: Program = {
  ...SKIPPED_THEN_READ,
  name: "sab2",
  path: {
    ...SKIPPED_THEN_READ.path,
    steps: [
      LAUNCH,
      {
        t: "act",
        action: {
          id: "a3",
          reads: [
            { slot: "1", optional: true },
            { slot: "2", optional: false },
          ],
          writes: "3",
        },
      },
    ],
  },
};

describe("#1456 AC1: an analyser that skips an input is caught", () => {
  const sabotaged = (
    workflow: Parameters<typeof checkWorkflow>[0],
  ): ReturnType<typeof checkWorkflow> => {
    const check = checkWorkflow(workflow);
    return { ...check, errors: check.errors.filter((found) => !found.code.startsWith("input.")) };
  };

  it("the real analyser rejects it, with a witness", async () => {
    const result = await evaluate(SKIPPED_THEN_READ, { runtimeScripts: 0 });
    expect(result.verdict).toBe("rejected-data");
    expect(result.problems).toEqual([]);
  });

  it("the sabotaged one is reported, and the program shrinks to a replayable minimum", async () => {
    const options = { runtimeScripts: 0, check: sabotaged };
    const result = await evaluate(SKIPPED_THEN_READ, options);
    expect(result.problems.join("\n")).toContain(
      "accepted ⇒ safe (S2/S3): a3 reads missing SoundOneDto",
    );
    const small = await minimise(SKIPPED_THEN_READ, async (candidate) => {
      try {
        return (await evaluate(candidate, options)).problems.length > 0;
      } catch {
        return false;
      }
    });
    expect(JSON.stringify(small).length).toBeLessThanOrEqual(
      JSON.stringify(SKIPPED_THEN_READ).length,
    );
    expect((await evaluate(small, options)).problems).not.toEqual([]);
  });
});

describe("#1456 AC2: a changed meaning of a join's value is caught, naming the node", () => {
  it("agrees with the real runtime as it is", async () => {
    const result = await evaluate(SKIPPED_THEN_OPTIONAL, { runtimeScripts: 8 });
    expect(result.verdict).toBe("accepted");
    expect(result.problems).toEqual([]);
    expect(result.runtimeRuns).toBeGreaterThan(0);
  });

  it("parts from it when a failed skipped branch is written", async () => {
    const result = await evaluate(SKIPPED_THEN_OPTIONAL, {
      runtimeScripts: 8,
      semantics: { skippedBranchWrites: true },
    });
    expect(result.problems.join("\n")).toMatch(/one meaning: reads differ .*a3/);
  });
});
