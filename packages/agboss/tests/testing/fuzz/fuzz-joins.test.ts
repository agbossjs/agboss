import { describe, expect, it } from "vitest";
import { defined } from "../../../src/testing/defined.js";
import { fuzzWorkflowPaths } from "../../../src/testing/fuzz/fuzz-workflow-paths.js";
import {
  childBesideAction,
  childrenOnly,
  itemsByStart,
  meetingByAction,
  meetingByStart,
  pairByAction,
  pairByStart,
  skippedBranch,
  skippedStepError,
  sparingQuorum,
  tripleByStart,
  twoErrorsByStart,
  wholeQuorum,
} from "./fixtures/failing-joins.application.js";

/** #1873: the `.onError` of a join is covered whoever launches it and however few its branches are. */

describe("a join a branch of which fails", () => {
  it.each([
    ["two branches launched by a start", pairByStart, 2],
    ["two branches launched by an action", pairByAction, 2],
    ["three branches launched by a start", tripleByStart, 2],
    ["a branch for each item of a start's list, or too many of them", itemsByStart, 3],
    ["an action beside a child workflow, which is given no order", childBesideAction, 2],
    ["a branch beside one that skips the error", skippedBranch, 2],
    ["a branch beside one that skips the step's failure", skippedStepError, 2],
    ["a quorum that needs every branch", wholeQuorum, 2],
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

describe("a join whose error path starts at a step the way through reaches later", () => {
  it.each([
    ["launched by a start", meetingByStart, 2],
    ["launched by an action", meetingByAction, 2],
    ["two errors to one step", twoErrorsByStart, 3],
  ])("counts an error path only where a branch failed: %s", async (_, application, ways) => {
    for (const seed of [1, 2, 3]) {
      const report = await fuzzWorkflowPaths(application, { seed, throwOnViolation: false });

      expect(report.violations).toEqual([]);
      const { uncoveredEdges, paths } = defined(report.workflows[0]);
      expect(uncoveredEdges).toEqual([]);
      expect(paths).toHaveLength(ways);
      for (const { visitedNodes, traversedEdges } of paths) {
        const kinds = traversedEdges.map((edge) => edge.split("|")[2]);
        const isThrough = visitedNodes.includes("rebook-action");
        // one of the two and never both: the join held, or it failed
        expect(kinds.filter((kind) => kind === "join-error")).toHaveLength(isThrough ? 0 : 1);
        expect(kinds.filter((kind) => kind === "join")).toHaveLength(isThrough ? 1 : 0);
      }
    }
  });
});

it.each([
  // the way out and the step it leads to
  [
    "of child workflows alone",
    childrenOnly,
    [/^first-trip-action\|/u, /\|join-error\|BookingError\|/u],
  ],
  ["of a quorum that spares a branch", sparingQuorum, [/\|join-error\|[^|]*QuorumNotReached\|/u]],
])("a join %s runs, and its error path is told as not covered", async (_, application, edges) => {
  const report = await fuzzWorkflowPaths(application, {
    seed: 1,
    maxPathsPerWorkflow: 4,
    throwOnViolation: false,
  });

  expect(report.violations.map(({ code }) => code)).toEqual(["fuzz.uncovered-edges"]);
  expect(defined(report.workflows[0]).uncoveredEdges).toEqual(
    edges.map((edge): unknown => expect.stringMatching(edge)),
  );
});
