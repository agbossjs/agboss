import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Application } from "../../../src/application/application.js";
import {
  Action,
  Injectable,
  provide,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { Ttl } from "../../../src/units/index.js";
import { days, seconds } from "../../../src/units/index.js";
import { verifyWorkflowRecovery } from "../../../src/testing/chaos/workflow-recovery.js";
import {
  DEFAULT_FUZZ_SEED,
  FUZZ_SEED_ENV_VARIABLE,
  FuzzRng,
} from "../../../src/testing/fuzz/fuzz-rng.js";
import { startInputOf } from "../../../src/testing/fuzz/shape-values.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toWorkflow } from "../../helpers/flow.js";
import {
  ChaosShopApplication,
  chaosWorld,
  DeclineWorkflow,
  LookWorkflow,
  OrderDto,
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
    expect(runs[0]?.workflows).toStrictEqual(["chaos-order-workflow"]);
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
    expect(run).toMatchObject({
      workflows: ["chaos-look-workflow"],
      seams: 0,
      scenarios: 0,
    });
    expect(run?.violations).toHaveLength(1);
    expect(run?.violations[0]?.code).toBe("chaos.no-idempotency-seams");
    expect(run?.violations[0]?.detail).toMatch(/chaos-look-workflow .* seed 5.*--seed/u);
    expect(run?.violations[0]).not.toHaveProperty("site");
    expect(run).not.toHaveProperty("nothingToVerify");
  });

  it("forks each node's rng from the workflow and node name", async () => {
    const seen: string[] = [];
    resetChaosWorld((key) => {
      if (key.startsWith("reserve:")) seen.push(key.slice("reserve:".length));
    });
    const expected = startInputOf(
      OrderDto,
      new FuzzRng(3).fork("chaos:chaos-order-workflow:chaos-order-workflow-start"),
      { seed: 3, cursor: 0, files: new Map() },
    ) as OrderDto;
    const unkeyed = startInputOf(OrderDto, new FuzzRng(3).fork(""), {
      seed: 3,
      cursor: 0,
      files: new Map(),
    }) as OrderDto;

    await verifyWorkflowRecovery(ChaosShopApplication, OrderWorkflow, 3);

    expect(expected.orderId).not.toBe(unkeyed.orderId);
    expect(seen).toContain(expected.orderId);
  });

  it("reports a no-seams violation only on the first start when multiple starts reach none", async () => {
    @WorkflowStart({
      name: "chaos-two-a-workflow-start",
      description: "First start",
      input: OrderDto,
    })
    class TwoAStart {}
    @WorkflowStart({
      name: "chaos-two-b-workflow-start",
      description: "Second start",
      input: OrderDto,
    })
    class TwoBStart {}
    @WorkflowFinish({
      name: "chaos-two-workflow-finish",
      description: "Done",
      output: OrderDto,
    })
    class TwoFinish {}
    @Workflow({
      name: "chaos-two-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(TwoAStart).toFinish(TwoFinish), onStart(TwoBStart).toFinish(TwoFinish)],
    })
    class TwoWorkflow {}
    @Application({
      name: "chaos-two-application",
      version: "1.0.0",
      workflows: [TwoWorkflow],
      budgets: TEST_BUDGETS,
    })
    class TwoApplication {}

    const runs = await verifyWorkflowRecovery(TwoApplication, TwoWorkflow, 2);

    expect(runs).toHaveLength(2);
    expect(runs[0]?.violations).toHaveLength(1);
    expect(runs[0]?.violations[0]?.code).toBe("chaos.no-idempotency-seams");
    expect(runs[1]?.violations).toStrictEqual([]);
  });

  it("selects the requested workflow when a child appears first, and forwards test options", async () => {
    @Injectable({ effect: "pure" })
    class GateService {
      constructor() {
        throw new Error("override required");
      }
      check(): void {
        throw new Error("override required");
      }
    }
    @Injectable({ effect: "pure" })
    class OpenGateService {
      check(): void {
        // allowed by override
      }
    }
    @Action({
      name: "chaos-gate-check-action",
      description: "Checks gate",
      timeout: seconds(10),
      effect: "read-only",
      deps: [GateService],
      input: { order: OrderDto },
      output: OrderDto,
    })
    class GateCheckAction {
      constructor(private readonly gate: GateService) {}
      execute(input: { readonly order: OrderDto }): Promise<OrderDto> {
        this.gate.check();
        return Promise.resolve(input.order);
      }
    }
    @WorkflowStart({
      name: "chaos-child-workflow-start",
      description: "Child start",
      input: OrderDto,
    })
    class ChildStart {}
    @WorkflowFinish({
      name: "chaos-child-workflow-finish",
      description: "Child finish",
      output: OrderDto,
    })
    class ChildFinish {}
    @Workflow({
      name: "chaos-child-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(ChildStart).toAction(GateCheckAction).toFinish(ChildFinish)],
    })
    class ChildWorkflow {}
    @WorkflowStart({
      name: "chaos-parent-workflow-start",
      description: "Parent start",
      input: OrderDto,
    })
    class ParentStart {}
    @WorkflowFinish({
      name: "chaos-parent-workflow-finish",
      description: "Parent finish",
      output: OrderDto,
    })
    class ParentFinish {}
    @Workflow({
      name: "chaos-parent-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(ParentStart).toWorkflow(ChildWorkflow).toFinish(ParentFinish)],
    })
    class ParentWorkflow {}
    @Application({
      name: "chaos-parent-application",
      version: "1.0.0",
      workflows: [ChildWorkflow, ParentWorkflow],
      providers: [GateService],
      budgets: TEST_BUDGETS,
    })
    class ParentApplication {}

    const runs = await verifyWorkflowRecovery(
      ParentApplication,
      ParentWorkflow,
      4,
      { services: [provide(GateService, new OpenGateService())] },
      false,
    );

    expect(runs).toMatchObject([
      {
        workflow: "chaos-parent-workflow",
        start: "chaos-parent-workflow-start",
        workflows: ["chaos-parent-workflow"],
        violations: [],
      },
    ]);
  });

  it("excludes sibling workflows that inject unreplaced stores when verifying one workflow", async () => {
    @Injectable({ effect: "pure" })
    class UnreplacedStoreService {
      constructor() {
        throw new Error("should not be constructed");
      }
    }
    @Injectable({ effect: "pure", deps: [UnreplacedStoreService] })
    class SiblingDep {
      readonly tag = "sibling";
      constructor(private readonly store: UnreplacedStoreService) {}
      hasStore(): boolean {
        return typeof this.store === "object";
      }
    }
    @Action({
      name: "chaos-sibling-store-action",
      description: "Uses an unreplaced store",
      timeout: seconds(10),
      effect: "read-only",
      deps: [SiblingDep],
      input: { order: OrderDto },
      output: OrderDto,
    })
    class SiblingStoreAction {
      constructor(private readonly dep: SiblingDep) {}
      execute(input: { readonly order: OrderDto }): Promise<OrderDto> {
        if (!this.dep.hasStore()) throw new Error("missing store");
        return Promise.resolve(input.order);
      }
    }
    @WorkflowStart({
      name: "chaos-sibling-ok-workflow-start",
      description: "Target start",
      input: OrderDto,
    })
    class TargetStart {}
    @WorkflowStart({
      name: "chaos-sibling-bad-workflow-start",
      description: "Sibling start",
      input: OrderDto,
    })
    class BadStart {}
    @WorkflowFinish({
      name: "chaos-sibling-workflow-finish",
      description: "Done",
      output: OrderDto,
    })
    class SharedFinish {}
    @Workflow({
      name: "chaos-sibling-ok-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(TargetStart).toFinish(SharedFinish)],
    })
    class TargetWorkflow {}
    @Workflow({
      name: "chaos-sibling-bad-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(BadStart).toAction(SiblingStoreAction).toFinish(SharedFinish)],
    })
    class BadWorkflow {}
    @Application({
      name: "chaos-sibling-only-application",
      version: "1.0.0",
      workflows: [TargetWorkflow, BadWorkflow],
      providers: [SiblingDep, UnreplacedStoreService],
      budgets: TEST_BUDGETS,
    })
    class SiblingOnlyApplication {}

    const spy = vi.spyOn(
      (await import("../../../src/testing/environment.js")).TestEnvironment,
      "of",
    );
    try {
      const runs = await verifyWorkflowRecovery(
        SiblingOnlyApplication,
        TargetWorkflow,
        7,
        { services: [provide(UnreplacedStoreService, {} as UnreplacedStoreService)] },
        false,
      );
      expect(runs).toMatchObject([{ workflow: "chaos-sibling-ok-workflow", violations: [] }]);
      expect(spy).toHaveBeenCalledWith(
        SiblingOnlyApplication,
        expect.objectContaining({ only: [TargetWorkflow] }),
      );
    } finally {
      spy.mockRestore();
    }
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
