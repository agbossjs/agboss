import { describe, expect, it } from "vitest";
import { EdgeKind, type FlowEdge, type FlowLaunch } from "../../../src/flow/analyse/flow-graph.js";
import { QuorumKind } from "../../../src/flow/ast.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { StepError } from "../../../src/index.js";
import { defined } from "../../../src/testing/defined.js";
import { failingBranchesOf } from "../../../src/testing/fuzz/failing-launch.js";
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

describe("failingBranchesOf", () => {
  const node = (id: string, kind: ComponentKind) => ({
    component: class StubComponent {
      readonly mark = id;
    },
    declaration: { kind },
  });
  const launchOf = (
    form: "in-parallel" | "for-each-item",
    listed: readonly string[],
    skip: Readonly<Record<string, readonly (abstract new (...args: never[]) => unknown)[]>> = {},
  ): FlowLaunch =>
    ({
      form,
      listed,
      branches: listed.map((id) => ({ node: id, skip: skip[id] ?? [] })),
    }) as never;

  it("drops an agent skipping StepError.Agent and a router skipping StepError.Router", () => {
    const agentLaunch = launchOf("in-parallel", ["a"], { a: [StepError.Agent] });
    const routerLaunch = launchOf("in-parallel", ["r"], { r: [StepError.Router] });
    const graph = {
      nodes: new Map([
        ["a", node("a", ComponentKind.Agent)],
        ["r", node("r", ComponentKind.Router)],
      ]),
      analysis: { graph: { edges: [] } },
    } as never;
    const err = class Boom extends Error {};
    expect(
      failingBranchesOf(
        graph,
        { kind: EdgeKind.JoinError, launch: agentLaunch, error: err } as never,
        new Set(),
      ),
    ).toBeUndefined();
    expect(
      failingBranchesOf(
        graph,
        { kind: EdgeKind.JoinError, launch: routerLaunch, error: err } as never,
        new Set(),
      ),
    ).toBeUndefined();
  });

  it("returns undefined for a per-item launch with no drivable branch", () => {
    const launch = launchOf("for-each-item", ["child"]);
    const graph = {
      nodes: new Map([["child", node("child", ComponentKind.Workflow)]]),
      analysis: { graph: { edges: [] } },
    } as never;
    const err = class Boom extends Error {};
    expect(
      failingBranchesOf(
        graph,
        { kind: EdgeKind.JoinError, launch, error: err } as never,
        new Set(),
      ),
    ).toBeUndefined();
  });

  it("checks a count quorum against all listed branches of an in-parallel launch, not the capped count", () => {
    const launch = launchOf("in-parallel", ["a", "b", "c", "d"]);
    const otherLaunch = launchOf("in-parallel", ["x"]);
    const graph = {
      nodes: new Map([
        ["a", node("a", ComponentKind.Action)],
        ["b", node("b", ComponentKind.Action)],
        ["c", node("c", ComponentKind.Action)],
        ["d", node("d", ComponentKind.Action)],
        ["x", node("x", ComponentKind.Action)],
      ]),
      analysis: {
        graph: {
          edges: [
            {
              kind: EdgeKind.Join,
              launch: otherLaunch,
              join: { quorum: { kind: QuorumKind.Count, min: 1 } },
            },
            { kind: EdgeKind.Join, launch, join: { quorum: { kind: QuorumKind.Count, min: 3 } } },
          ],
        },
      },
    } as never;
    const edge = {
      kind: EdgeKind.JoinError,
      launch,
      error: StepError.QuorumNotReached,
    } as never;
    expect(failingBranchesOf(graph, edge, new Set())).toBeUndefined();
  });

  it("matches the quorum of its own launch and counts skipped branches toward a quorum", () => {
    const sparingLaunch = launchOf("in-parallel", ["x", "y"]);
    const ownLaunch = launchOf("in-parallel", ["a", "b"], { a: [StepError.Action] });
    const graph = {
      nodes: new Map([
        ["x", node("x", ComponentKind.Action)],
        ["y", node("y", ComponentKind.Action)],
        ["a", node("a", ComponentKind.Action)],
        ["b", node("b", ComponentKind.Action)],
      ]),
      analysis: {
        graph: {
          edges: [
            {
              kind: EdgeKind.Join,
              launch: sparingLaunch,
              join: { quorum: { kind: QuorumKind.Count, min: 1 } },
            },
            {
              kind: EdgeKind.Join,
              launch: ownLaunch,
              join: { quorum: { kind: QuorumKind.Count, min: 2 } },
            },
          ],
        },
      },
    } as never;
    const edge = {
      kind: EdgeKind.JoinError,
      launch: ownLaunch,
      error: StepError.QuorumNotReached,
    } as never;
    expect(failingBranchesOf(graph, edge, new Set())).toEqual({
      nodes: new Set(["a", "b"]),
      count: 2,
    });
  });

  it("ignores an earlier launch's quorum when its own launch has none", () => {
    const sparingLaunch = launchOf("in-parallel", ["x", "y"]);
    const plainLaunch = launchOf("in-parallel", ["a", "b"]);
    const graph = {
      nodes: new Map([
        ["x", node("x", ComponentKind.Action)],
        ["y", node("y", ComponentKind.Action)],
        ["a", node("a", ComponentKind.Action)],
        ["b", node("b", ComponentKind.Action)],
      ]),
      analysis: {
        graph: {
          edges: [
            {
              kind: EdgeKind.Join,
              launch: sparingLaunch,
              join: { quorum: { kind: QuorumKind.Count, min: 1 } },
            },
            { kind: EdgeKind.Join, launch: plainLaunch, join: {} },
          ],
        },
      },
    } as never;
    const err = class Boom extends Error {};
    const edge = { kind: EdgeKind.JoinError, launch: plainLaunch, error: err } as never;
    expect(failingBranchesOf(graph, edge, new Set())).toEqual({
      nodes: new Set(["a", "b"]),
      count: 2,
    });
  });

  it("returns undefined for a groups quorum", () => {
    const launch = launchOf("in-parallel", ["a", "b"]);
    const graph = {
      nodes: new Map([
        ["a", node("a", ComponentKind.Action)],
        ["b", node("b", ComponentKind.Action)],
      ]),
      analysis: {
        graph: {
          edges: [
            {
              kind: EdgeKind.Join,
              launch,
              join: { quorum: { kind: QuorumKind.Groups, groups: [] } },
            },
          ],
        },
      },
    } as never;
    const edge = {
      kind: EdgeKind.JoinError,
      launch,
      error: StepError.QuorumNotReached,
    } as never;
    expect(failingBranchesOf(graph, edge, new Set())).toBeUndefined();
  });
});
