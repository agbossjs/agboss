import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { ProfileError } from "../../src/config/profile-error.js";
import { Workflow, WorkflowFinish, WorkflowStart } from "../../src/index.js";
import { workflowProofs } from "../../src/internal-proofs.js";
import {
  fuzzWorkflow,
  proofs,
  workflowClassOf,
  workflowsOf,
} from "../../src/testing/workflow-proofs.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, Ttl } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import {
  ChaosShopApplication,
  OrderDto,
  OrderWorkflow,
  PauseWorkflow,
} from "./chaos/fixtures/chaos-shop.application.js";
import { ProfileApplication } from "./fixtures/profile-app/profile.application.js";
import { FuzzShopApplication, ShopWorkflow } from "./fuzz/fixtures/fuzz-shop.application.js";

/** #1625 AC5: what `agboss test <workflow> --fuzz | --chaos` runs when the workflow has no test. */

describe("workflow proofs", () => {
  it("are what @agboss/core/internal loads on the call", async () => {
    expect(await workflowProofs()).toBe(proofs);
  });

  it("find a workflow's class by its class name; none is undefined", async () => {
    const named = (className: string, name: string) =>
      workflowClassOf(ChaosShopApplication, { className, name });

    expect(await named("OrderWorkflow", "chaos-order-workflow")).toBe(OrderWorkflow);
    // a name the source computes is not known to the caller: the class name is enough
    expect(await named("OrderWorkflow", "order-workflow")).toBe(OrderWorkflow);
    expect(await named("MissingWorkflow", "chaos-order-workflow")).toBeUndefined();
  });

  it("fuzz one workflow with the seed given: the summary of its run", async () => {
    const run = await fuzzWorkflow(FuzzShopApplication, ShopWorkflow, 42);

    expect(run).toMatchObject({
      workflow: "shop-workflow",
      seed: 42,
      workflows: ["shop-workflow"],
      violations: [],
    });
    expect(run.coveredEdges).toBe(run.edges);
    expect(run.pathsRun).toBeGreaterThan(1);
  });

  it("workflowsOf lists every workflow of the application", async () => {
    expect((await workflowsOf(ChaosShopApplication)).map((one) => one.name)).toEqual([
      "chaos-order-workflow",
      "chaos-decline-workflow",
      "chaos-look-workflow",
      "chaos-pause-workflow",
    ]);
  });

  it("workflowClassOf picks by workflow name when two classes share a class name", async () => {
    const makeWorkflow = (name: string) => {
      @WorkflowStart({ name: `${name}-start`, description: "d", input: OrderDto })
      class Start {}
      @WorkflowFinish({ name: `${name}-finish`, description: "d", output: OrderDto })
      class Finish {}
      @Workflow({
        name,
        version: "1.0.0",
        runTtl: days(7),
        historyTtl: Ttl.Forever,
        flow: [onStart(Start).toFinish(Finish)],
      })
      class SameClass {}
      return SameClass;
    };
    const first = makeWorkflow("alpha-same-workflow");
    const second = makeWorkflow("beta-same-workflow");
    @Application({
      name: "same-name-application",
      version: "1.0.0",
      modelProvider: TestModelProvider,
      workflows: [first, second],
      budgets: TEST_BUDGETS,
    })
    class SameNameApplication {}

    expect(
      await workflowClassOf(SameNameApplication, {
        className: "SameClass",
        name: "beta-same-workflow",
      }),
    ).toBe(second);
    expect(
      await workflowClassOf(SameNameApplication, {
        className: "SameClass",
        name: "alpha-same-workflow",
      }),
    ).toBe(first);
  });

  it("forwards profile to TestEnvironment in workflowClassOf and workflowsOf", async () => {
    await expect(
      workflowClassOf(
        ProfileApplication,
        { className: "ProfileKidWorkflow", name: "profile-kid-workflow" },
        "nope",
      ),
    ).rejects.toBeInstanceOf(ProfileError);
    await expect(workflowsOf(ProfileApplication, "nope")).rejects.toBeInstanceOf(ProfileError);
  });

  it("fuzzWorkflow returns violations instead of throwing when a workflow has uncovered edges", async () => {
    const run = await fuzzWorkflow(ChaosShopApplication, PauseWorkflow, 1);

    expect(run.workflow).toBe("chaos-pause-workflow");
    expect(run.violations.map((one) => one.code)).toContain("fuzz.uncovered-edges");
  });
});
