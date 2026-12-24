import { describe, expect, it } from "vitest";
import { workflowProofs } from "../../src/internal-proofs.js";
import { fuzzWorkflow, proofs, workflowClassOf } from "../../src/testing/workflow-proofs.js";
import { ChaosShopApplication, OrderWorkflow } from "./chaos/fixtures/chaos-shop.application.js";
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
});
