import { beforeEach, describe, expect, it } from "vitest";
import { CompensationReason } from "../../../src/flow/compensation.js";
import { GraphFuzzError } from "../../../src/testing/fuzz/fuzz-errors.js";
import { fuzzWorkflowPaths } from "../../../src/testing/fuzz/fuzz-workflow-paths.js";
import { TestSetupError } from "../../../src/testing/errors.js";
import { CodeReviewApplication } from "../fixtures/code-review.workflow.js";
import {
  FuzzShopApplication,
  ShipGateRouter,
  ShopWorkflow,
  UnpackLineAction,
  resetShopReal,
  shopReal,
} from "./fixtures/fuzz-shop.application.js";

/** #1623 AC2, AC3 — the compiled graph explored at $0, its undos checked. */

beforeEach(resetShopReal);

/** The error `work` rejects with. */
async function rejectionOf(work: Promise<unknown>): Promise<GraphFuzzError> {
  const error: unknown = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof GraphFuzzError))
    throw new Error(`expected a GraphFuzzError, got ${String(error)}`);
  return error;
}

describe("fuzzWorkflowPaths", () => {
  it("covers routes, oneOf branches, onError, a forEachItem bound and LIFO saga compensations", async () => {
    const report = await fuzzWorkflowPaths(FuzzShopApplication, { seed: 42 });
    const [shop] = report.workflows;
    expect(report.violations).toEqual([]);
    expect(shop?.uncoveredEdges).toEqual([]);
    expect(shop?.coveredEdges).toHaveLength(shop?.totalEdges ?? -1);
    expect(report.totalPathsRun).toBe(shop?.paths.length);
    const finishes = new Set(shop?.paths.map((path) => path.finish));
    expect([...finishes].sort()).toEqual([
      "held-workflow-finish",
      "packed-workflow-finish",
      "rejected-workflow-finish",
      "shipped-workflow-finish",
    ]);
    // the failed join undid its finished branches newest first
    const joinUndos = shop?.paths
      .flatMap((path) => path.compensations)
      .filter((undo) => undo.reason === CompensationReason.JoinFailed);
    expect(joinUndos?.map((undo) => undo.sequence)).toEqual([2, 1]);
    // a side path's undo
    expect(
      shop?.paths.some((path) =>
        path.compensations.some((undo) => undo.reason === CompensationReason.SidePath),
      ),
    ).toBe(true);
    // the real router never ran: every node answered by the fuzzer
    expect(shopReal.routerRuns).toBe(0);
  });

  it("gives the same report for the same seed", async () => {
    const first = await fuzzWorkflowPaths(FuzzShopApplication, { seed: 7 });
    const second = await fuzzWorkflowPaths(FuzzShopApplication, { seed: 7 });
    expect(second).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("runs realComponents against fuzzed boundary DTOs at $0", async () => {
    const report = await fuzzWorkflowPaths(FuzzShopApplication, {
      seed: 42,
      realComponents: [ShipGateRouter],
      maxPathsPerWorkflow: 24,
    });
    expect(report.violations).toEqual([]);
    expect(shopReal.routerRuns).toBeGreaterThan(0);
  });

  it("steers a loop out after maxLoopVisits and covers a model router", async () => {
    const report = await fuzzWorkflowPaths(CodeReviewApplication, { seed: 3, maxLoopVisits: 2 });
    expect(report.violations).toEqual([]);
    expect(report.workflows[0]?.uncoveredEdges).toEqual([]);
  });
});

describe("fuzzWorkflowPaths sabotage", () => {
  it("fails when a real router throws on a boundary value, naming the seed and the path", async () => {
    shopReal.isRouterBroken = true;
    const error = await rejectionOf(
      fuzzWorkflowPaths(FuzzShopApplication, {
        seed: 42,
        realComponents: [ShipGateRouter],
        maxPathsPerWorkflow: 24,
      }),
    );
    expect(error.code).toBe("fuzz.unexpected-runtime-error");
    expect(error.message).toMatch(/shop-workflow path \d+ \(seed 42\): \[step\.router\]/);
    expect(error.report.violations.every((one) => one.pathIndex !== undefined)).toBe(true);
  });

  it("fails when an undo action fails", async () => {
    const error = await rejectionOf(
      fuzzWorkflowPaths(FuzzShopApplication, { seed: 42, realComponents: [UnpackLineAction] }),
    );
    const codes = new Set(error.violations.map((one) => one.code));
    expect(codes.has("fuzz.dangling-compensation")).toBe(true);
    expect(error.message).toMatch(/an undo failed: unpack-line-action undoing pack-line-action/);
  });

  it("fails a search that hits its limit with the counts it explored", async () => {
    const error = await rejectionOf(
      fuzzWorkflowPaths(FuzzShopApplication, { seed: 42, maxPathsPerWorkflow: 1 }),
    );
    expect(error.code).toBe("fuzz.uncovered-edges");
    expect(error.message).toMatch(/of 15 edges not covered after 1 of at most 1 paths/);
    expect(error.message.split("\n")[0]).toBe(
      "fuzzWorkflowPaths: 1 violation(s) after 1 path(s) — 1 × fuzz.uncovered-edges; reproduce with { seed: 42 } (or AGBOSS_FUZZ_SEED=42)",
    );
    expect(error.message).toMatch(/\n {2}\[fuzz\.uncovered-edges\] shop-workflow \(seed 42\): /);
  });

  it("enforces coverage with realComponents when asked, and lists paths and uncovered edges either way", async () => {
    const relaxed = await fuzzWorkflowPaths(FuzzShopApplication, {
      seed: 42,
      realComponents: [ShipGateRouter],
      maxPathsPerWorkflow: 2,
    });
    expect(relaxed.violations).toEqual([]);
    expect(relaxed.workflows[0]?.pathsRun).toBe(2);
    expect(relaxed.workflows[0]?.uncoveredEdges.length).toBeGreaterThan(0);
    const error = await rejectionOf(
      fuzzWorkflowPaths(FuzzShopApplication, {
        seed: 42,
        realComponents: [ShipGateRouter],
        maxPathsPerWorkflow: 2,
        requireFullEdgeCoverage: true,
      }),
    );
    expect(error.code).toBe("fuzz.uncovered-edges");
    expect(error.report.workflows[0]?.pathsRun).toBe(2);
    expect(error.report.workflows[0]?.uncoveredEdges).toEqual(relaxed.workflows[0]?.uncoveredEdges);
  });

  it("returns the violations instead when asked", async () => {
    const report = await fuzzWorkflowPaths(FuzzShopApplication, {
      seed: 42,
      maxPathsPerWorkflow: 1,
      throwOnViolation: false,
    });
    expect(report.violations.map((one) => one.code)).toEqual(["fuzz.uncovered-edges"]);
    expect(report.workflows[0]?.uncoveredEdges.length).toBeGreaterThan(0);
  });

  it("refuses limits that are no counts and a workflow of another application", async () => {
    await expect(
      fuzzWorkflowPaths(FuzzShopApplication, { maxPathsPerWorkflow: 0 }),
    ).rejects.toThrow(TestSetupError);
    await expect(
      fuzzWorkflowPaths(CodeReviewApplication, { workflows: [ShopWorkflow] }),
    ).rejects.toThrow(/ShopWorkflow is not a workflow of the application/);
  });
});
