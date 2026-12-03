import { describe, expect, it } from "vitest";
import { evaluate } from "./evaluate.js";
import type { Program } from "./program.js";

/**
 * #1456: findings of the generator that are open or fixed, each as the minimal program it was shrunk to.
 */

/**
 * F1 (open, S5): the worst case of one call counts a launch's branches on the join edge only
 * (`mostRunning`, `src/flow/analyse/steps.ts`; #1366 pins "not on a join-error edge"). Here the main path
 * takes 3 steps (a1, a2, a5), the launch's failure path 4 (a1, a2, a3, a4): `check` says the worst case is 3.
 */
const JOIN_FAILURE_PATH: Program = {
  name: "f1",
  path: {
    steps: [
      {
        t: "par",
        branches: [
          { action: { id: "a1", reads: [], writes: "3" }, skip: false },
          {
            action: { id: "a2", reads: [{ slot: "m", optional: false }], writes: "4" },
            skip: false,
          },
        ],
        onError: {
          steps: [
            { t: "act", action: { id: "a3", reads: [], writes: "1" } },
            {
              t: "act",
              action: { id: "a4", reads: [{ slot: "1", optional: false }], writes: "1" },
            },
          ],
          end: { t: "finish", finish: { id: "f1", reads: "1" } },
        },
      },
      {
        t: "act",
        action: {
          id: "a5",
          reads: [
            { slot: "3", optional: false },
            { slot: "4", optional: true },
          ],
          writes: "4",
        },
      },
    ],
    end: { t: "finish", finish: { id: "f2", reads: "4" } },
  },
};

describe("#1456 findings", () => {
  it("F1 (open): a run that fails a launch takes more steps than the worst case", async () => {
    const strict = await evaluate(JOIN_FAILURE_PATH, {
      runtimeScripts: 0,
      strictJoinErrorSteps: true,
    });
    expect(strict.verdict).toBe("accepted");
    expect(strict.problems.join("\n")).toContain("S5): 4 steps above the worst case 3");
    const lenient = await evaluate(JOIN_FAILURE_PATH, { runtimeScripts: 2 });
    expect(lenient.problems).toEqual([]);
  });
});
