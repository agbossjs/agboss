import { describe, expect, it } from "vitest";
import { defined } from "../../../src/testing/defined.js";
import { fuzzWorkflowPaths } from "../../../src/testing/fuzz/fuzz-workflow-paths.js";
import {
  itemsByStart,
  pairByAction,
  pairByStart,
  tripleByStart,
} from "./fixtures/failing-joins.application.js";

/** #1873: the `.onError` of a join is covered whoever launches it and however few its branches are. */

describe("a join a branch of which fails", () => {
  it.each([
    ["two branches launched by a start", pairByStart, 2],
    ["two branches launched by an action", pairByAction, 2],
    ["three branches launched by a start", tripleByStart, 2],
    ["a branch for each item of a start's list, or too many of them", itemsByStart, 3],
  ])("takes its error path: %s", async (_, application, ways) => {
    for (const seed of [1, 2, 3]) {
      const report = await fuzzWorkflowPaths(application, { seed, throwOnViolation: false });

      expect(report.violations).toEqual([]);
      const { uncoveredEdges, paths } = defined(report.workflows[0]);
      expect(uncoveredEdges).toEqual([]);
      // the way through and each way out: no path is spent on looking for one
      expect(paths).toHaveLength(ways);
    }
  });
});
