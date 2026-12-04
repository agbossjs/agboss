import { describe, expect, it } from "vitest";
import { evaluate } from "./evaluate.js";
import type { Program } from "./program.js";

/**
 * #1456: findings of the generator that are open or fixed, each as the minimal program it was shrunk to.
 */

/**
 * F1 (fixed, S5; Decision 98): the worst case of one call counted a launch's branches on the join edge only, so a
 * run that failed the launch and took its side path took more steps than `check` said. `mostRunning`
 * (`src/flow/analyse/steps.ts`) now counts them on the join-error edge too. The main path takes 3 steps (a1, a2,
 * a5), the launch's failure path 4 (a1, a2, a3, a4): the worst case is 4.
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
  it("F1 (fixed): a run that fails a launch stays within the worst case", async () => {
    const result = await evaluate(JOIN_FAILURE_PATH, { runtimeScripts: 2 });
    expect(result.verdict).toBe("accepted");
    expect(result.problems).toEqual([]);
  });
});
