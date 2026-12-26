import { beforeEach, describe, expect, it } from "vitest";
import { defined } from "../../../src/testing/defined.js";
import { CompensationReason } from "../../../src/flow/compensation.js";
import { GraphFuzzError } from "../../../src/testing/fuzz/fuzz-errors.js";
import { fuzzWorkflowPaths } from "../../../src/testing/fuzz/fuzz-workflow-paths.js";
import { TestSetupError } from "../../../src/testing/errors.js";
import { CodeReviewApplication } from "../fixtures/code-review.workflow.js";
import {
  FamilyAskWorkflow,
  FamilyChildWorkflow,
  FamilyWorkflow,
  FamilyStampAction,
  FuzzContextApplication,
  FuzzFamilyApplication,
  labelerStops,
  OfflineLabeler,
} from "./fixtures/fuzz-family.application.js";
import {
  FuzzShopApplication,
  RefundChargeAction,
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
    const shop = defined(report.workflows[0]);
    expect(report.violations).toEqual([]);
    expect(shop.uncoveredEdges).toEqual([]);
    expect(shop.coveredEdges).toHaveLength(shop.totalEdges);
    expect(report.totalPathsRun).toBe(shop.paths.length);
    // the seed decides the paths, each steered to what no path took before it
    expect(shop.paths.map((path) => path.visitedNodes.join(">"))).toEqual([
      "shop-workflow-start>triage-agent>list-lines-action>rejected-workflow-finish",
      "shop-workflow-start>triage-agent>reserve-stock-action>charge-card-action>ship-gate-router>held-workflow-finish",
      "shop-workflow-start>triage-agent>reserve-stock-action>charge-card-action>release-stock-action>rejected-workflow-finish",
      "shop-workflow-start>triage-agent>list-lines-action>pack-line-action>pack-line-action>seal-box-action>packed-workflow-finish",
      "shop-workflow-start>triage-agent>reserve-stock-action>charge-card-action>ship-gate-router>ship-parcel-action>shipped-workflow-finish",
      "shop-workflow-start>triage-agent>list-lines-action>pack-line-action>pack-line-action>pack-line-action>rejected-workflow-finish",
    ]);
    expect(shop.paths.at(-1)?.compensations).toEqual([
      {
        action: "pack-line-action",
        compensator: "unpack-line-action",
        reason: CompensationReason.JoinFailed,
        sequence: 2,
      },
      {
        action: "pack-line-action",
        compensator: "unpack-line-action",
        reason: CompensationReason.JoinFailed,
        sequence: 1,
      },
    ]);
    // the search stops once every edge is covered
    expect(shop.pathsRun).toBe(shop.paths.length);
    expect(
      shop.paths
        .at(-1)
        ?.traversedEdges.some(
          (key) => !shop.paths.slice(0, -1).some((path) => path.traversedEdges.includes(key)),
        ),
    ).toBe(true);
    const finishes = new Set(shop.paths.map((path) => path.finish));
    expect([...finishes].sort()).toEqual([
      "held-workflow-finish",
      "packed-workflow-finish",
      "rejected-workflow-finish",
      "shipped-workflow-finish",
    ]);
    // the failed join undid its finished branches newest first
    const joinUndos = shop.paths
      .flatMap((path) => path.compensations)
      .filter((undo) => undo.reason === CompensationReason.JoinFailed);
    expect(joinUndos.map((undo) => undo.sequence)).toEqual([2, 1]);
    // a side path's undo
    expect(
      shop.paths.some((path) =>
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

  it("runs every path the limit allows once a real component is fed, past full coverage", async () => {
    const report = await fuzzWorkflowPaths(FuzzShopApplication, {
      seed: 42,
      realComponents: [RefundChargeAction],
      maxPathsPerWorkflow: 12,
    });
    expect(report.workflows[0]?.uncoveredEdges).toEqual([]);
    expect(report.workflows[0]?.pathsRun).toBe(12);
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
    // a rejected run counts no edge and names its error; what it drove, its undos
    expect(error.report.workflows[0]?.pathsRun).toBe(24);
    expect(error.report.workflows[0]?.paths.find((path) => path.status === "failed")).toEqual({
      workflow: "shop-workflow",
      start: "shop-workflow-start",
      pathIndex: 6,
      seed: 42,
      compensations: [
        {
          action: "charge-card-action",
          compensator: "refund-charge-action",
          reason: CompensationReason.ExecutionFailed,
          sequence: 2,
        },
        {
          action: "reserve-stock-action",
          compensator: "release-stock-action",
          reason: CompensationReason.ExecutionFailed,
          sequence: 1,
        },
      ],
      visitedNodes: [
        "shop-workflow-start",
        "triage-agent",
        "reserve-stock-action",
        "charge-card-action",
        "release-stock-action",
      ],
      traversedEdges: [],
      status: "failed",
      errorCode: "step.router",
    });
  });

  it("fails when an undo action fails", async () => {
    const error = await rejectionOf(
      fuzzWorkflowPaths(FuzzShopApplication, {
        seed: 42,
        realComponents: [UnpackLineAction],
        maxPathsPerWorkflow: 12,
      }),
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
    expect(error.violations[0]?.message).toBe(
      "12 of 15 edges not covered after 1 of at most 1 paths: charge-card-action|release-stock-action|error|PaymentDeclinedError||; charge-card-action|ship-gate-router|next||ChargeDto:false|; list-lines-action|pack-line-action|launch||listOf(LineDto):false,LineDto:false|; list-lines-action|rejected-workflow-finish|join-error|PackingError|listOf(LineDto):false|; list-lines-action|seal-box-action|join||listOf(LineDto):false|; release-stock-action|rejected-workflow-finish|next|||; reserve-stock-action|charge-card-action|next||ReservationDto:false|; seal-box-action|packed-workflow-finish|next|||; ship-gate-router|held-workflow-finish|route|||; ship-gate-router|ship-parcel-action|route|||; ship-parcel-action|shipped-workflow-finish|next||ParcelDto:false|; triage-agent|reserve-stock-action|case||SmallOrderDto:true|SmallOrderDto",
    );
    const [one] = error.report.workflows;
    expect(one?.coveredEdges).toHaveLength(3);
    expect(one?.coveredEdges.some((key) => one.uncoveredEdges.includes(key))).toBe(false);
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
    ).rejects.toThrow(
      new TestSetupError({
        message: "fuzzWorkflowPaths: maxPathsPerWorkflow must be a whole number from 1",
      }),
    );
    await expect(fuzzWorkflowPaths(FuzzShopApplication, { maxLoopVisits: 1.5 })).rejects.toThrow(
      "fuzzWorkflowPaths: maxLoopVisits must be a whole number from 1",
    );
    await expect(
      fuzzWorkflowPaths(CodeReviewApplication, { workflows: [ShopWorkflow] }),
    ).rejects.toThrow(/ShopWorkflow is not a workflow of the application/);
  });
});

describe("fuzzWorkflowPaths across a child workflow and at a pause", () => {
  it("counts the edges a child's own run took, and fuzzes the child as a workflow of its own", async () => {
    const report = await fuzzWorkflowPaths(FuzzFamilyApplication, {
      seed: 42,
      workflows: [FamilyWorkflow, FamilyChildWorkflow],
    });
    expect(report.workflows.map((one) => [one.workflow, one.uncoveredEdges])).toEqual([
      ["family-workflow", []],
      ["family-child-workflow", []],
    ]);
    expect(report.workflows[0]?.paths[0]?.visitedNodes).toEqual([
      "family-workflow-start",
      "family-child-workflow",
      "family-label-action",
      "family-workflow-finish",
    ]);
  });

  it("reports a run resting at a pause, with no finish, and the edge past it uncovered", async () => {
    const report = await fuzzWorkflowPaths(FuzzFamilyApplication, {
      seed: 42,
      workflows: [FamilyAskWorkflow],
      maxPathsPerWorkflow: 2,
      throwOnViolation: false,
    });
    const [ask] = report.workflows;
    expect(ask?.paths.map((path) => [path.status, path.finish])).toEqual([
      ["paused", undefined],
      ["paused", undefined],
    ]);
    expect(ask?.uncoveredEdges).toEqual([
      "family-question-external-task|family-answered-workflow-finish|next||AnswerDto:false|",
    ]);
    expect(report.violations.map((one) => one.code)).toEqual(["fuzz.uncovered-edges"]);
  });
});

describe("fuzzWorkflowPaths with the test's tenant, execution and services", () => {
  const stamp = {
    seed: 42,
    realComponents: [FamilyStampAction],
    maxPathsPerWorkflow: 1,
    throwOnViolation: false,
    services: [OfflineLabeler],
    tenant: { tenantId: "t-1", shop: "toys" },
    execution: { locale: "en" },
  } as const;
  const failuresOf = async (
    options: Parameters<typeof fuzzWorkflowPaths>[1],
  ): Promise<readonly string[]> =>
    (await fuzzWorkflowPaths(FuzzContextApplication, options)).violations.map((one) => one.message);

  it("runs every path with them, and closes each path's environment", async () => {
    labelerStops.count = 0;
    expect(await failuresOf(stamp)).toEqual([]);
    expect(labelerStops.count).toBe(1);
  });

  it("fails a path without each of them", async () => {
    const { services: _services, ...withoutServices } = stamp;
    expect(await failuresOf(withoutServices)).toEqual([
      expect.stringMatching(/the real labeler is offline/),
    ]);
    const { tenant: _tenant, ...withoutTenant } = stamp;
    expect(await failuresOf(withoutTenant)).toEqual([expect.stringMatching(/^\[validation\./)]);
    const { execution: _execution, ...withoutExecution } = stamp;
    expect(await failuresOf(withoutExecution)).toEqual([expect.stringMatching(/^\[validation\./)]);
  });
});
