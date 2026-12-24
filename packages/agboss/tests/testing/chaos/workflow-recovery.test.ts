import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyWorkflowRecovery } from "../../../src/testing/chaos/workflow-recovery.js";
import { DEFAULT_FUZZ_SEED, FUZZ_SEED_ENV_VARIABLE } from "../../../src/testing/fuzz/fuzz-rng.js";
import {
  ChaosShopApplication,
  chaosWorld,
  DeclineWorkflow,
  LookWorkflow,
  OrderWorkflow,
  resetChaosBugs,
  resetChaosWorld,
} from "./fixtures/chaos-shop.application.js";
import { ChaosDeskApplication, DeskWorkflow } from "./fixtures/chaos-desk.application.js";

/** #1625 AC5: `agboss test <workflow> --chaos` on a workflow with no test — its starts run on generated values. */

beforeEach(() => {
  resetChaosBugs();
  resetChaosWorld(() => undefined);
});
afterEach(() => {
  resetChaosBugs();
  vi.unstubAllEnvs();
});

describe("verifyWorkflowRecovery", () => {
  it("runs the actions' own code on a generated input and holds the primary at each seam", async () => {
    const runs = await verifyWorkflowRecovery(ChaosShopApplication, OrderWorkflow, 3);

    // reserve (runOnce, one phase) and charge (sendOnce, two)
    expect(runs).toEqual([
      {
        workflow: "chaos-order-workflow",
        start: "chaos-order-workflow-start",
        seed: 3,
        workflows: ["chaos-order-workflow"],
        seams: 2,
        scenarios: 3,
        violations: [],
      },
    ]);
  });

  it("finds a charge sent twice, with its code and site, and does not throw", async () => {
    chaosWorld.bugs.brokenReconcile = true;

    const runs = await verifyWorkflowRecovery(ChaosShopApplication, OrderWorkflow);

    expect(runs).toHaveLength(1);
    expect(runs[0]?.violations).toMatchObject([
      { code: "chaos.duplicate-side-effect", site: { seam: { kind: "sendOnce", name: "charge" } } },
    ]);
  });

  it("a workflow known to have no seam has nothing to verify: no violation, and it says so", async () => {
    const [run] = await verifyWorkflowRecovery(ChaosShopApplication, LookWorkflow, 5, {}, false);

    expect(run).toMatchObject({ seams: 0, scenarios: 0, violations: [], nothingToVerify: true });
  });

  it("a workflow whose seams the run did not reach fails closed, naming the workflow and the seed", async () => {
    const [run, ...others] = await verifyWorkflowRecovery(ChaosShopApplication, LookWorkflow, 5);

    expect(others).toEqual([]);
    expect(run).toMatchObject({ seams: 0, scenarios: 0 });
    expect(run?.violations).toHaveLength(1);
    expect(run?.violations[0]?.code).toBe("chaos.no-idempotency-seams");
    expect(run?.violations[0]?.detail).toMatch(/chaos-look-workflow .* seed 5.*--seed/u);
    expect(run).not.toHaveProperty("nothingToVerify");
  });

  it("the undo of a step runs its own code too", async () => {
    const [run] = await verifyWorkflowRecovery(ChaosShopApplication, DeclineWorkflow);

    expect(run?.violations).toEqual([]);
    expect(run?.seams).toBeGreaterThan(1);
  });

  it("answers the agents and model routers, out of a loop, for every seed; a start with no seam is told and passes beside one that has some", async () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const runs = await verifyWorkflowRecovery(ChaosDeskApplication, DeskWorkflow, seed);

      expect(runs.map(({ start, seams, violations }) => ({ start, seams, violations }))).toEqual([
        { start: "chaos-desk-status-workflow-start", seams: 0, violations: [] },
        { start: "chaos-desk-workflow-start", seams: 1, violations: [] },
      ]);
    }
  });

  it("without a seed takes AGBOSS_FUZZ_SEED, else the default one", async () => {
    vi.stubEnv(FUZZ_SEED_ENV_VARIABLE, "");
    expect((await verifyWorkflowRecovery(ChaosShopApplication, LookWorkflow))[0]?.seed).toBe(
      DEFAULT_FUZZ_SEED,
    );
    vi.stubEnv(FUZZ_SEED_ENV_VARIABLE, "9");
    expect((await verifyWorkflowRecovery(ChaosShopApplication, LookWorkflow))[0]?.seed).toBe(9);
  });

  it("what the run itself failed with is thrown as it is, never read as a violation", async () => {
    chaosWorld.record = () => {
      throw new TypeError("the provider client is not configured");
    };

    await expect(verifyWorkflowRecovery(ChaosShopApplication, OrderWorkflow)).rejects.toThrow(
      /the provider client is not configured/u,
    );
  });
});
