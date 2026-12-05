/** #862: `module.runArbiter` — one `@Arbiter` of a slice on one answer, as a launch's quorum asks it. */
import { afterEach, describe, expect, it } from "vitest";
import { testModule, type TestModule } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { CheckedPanelWorkflow } from "../flow/fixtures/quorum-runtime.fixture.js";
import {
  InRangeArbiter,
  resetPanel,
  RisksPanelAgent,
  SkillsPanelAgent,
} from "../flow/fixtures/quorum-runtime-parts.js";

let module: TestModule | undefined;

afterEach(async () => {
  await module?.close();
  module = undefined;
});

describe("testModule.runArbiter", () => {
  it("a code arbiter of the slice counts an answer in range and refuses one out of range", async () => {
    resetPanel();
    module = await testModule({
      components: [CheckedPanelWorkflow, TestModelProvider],
      modelProvider: TestModelProvider,
      budgets: TEST_BUDGETS,
    });

    const counted = await module.runArbiter(InRangeArbiter, SkillsPanelAgent, { score: 7 });
    const rejected = await module.runArbiter(InRangeArbiter, RisksPanelAgent, { score: 12 });

    expect([counted.output, rejected.output]).toEqual([true, false]);
    expect(counted.spend.totalUsd).toBe(0);
  });

  it("an arbiter that throws is a StepError.Arbiter, never a rejection of the answer", async () => {
    resetPanel();
    module = await testModule({
      components: [CheckedPanelWorkflow, TestModelProvider],
      modelProvider: TestModelProvider,
      budgets: TEST_BUDGETS,
    });

    await expect(
      module.runArbiter(InRangeArbiter, SkillsPanelAgent, { score: 13 }),
    ).rejects.toBeInstanceOf(StepError.Arbiter);
  });

  it("a class that is no @Arbiter is a setup error", async () => {
    module = await testModule({
      components: [CheckedPanelWorkflow, TestModelProvider],
      modelProvider: TestModelProvider,
      budgets: TEST_BUDGETS,
    });

    await expect(
      module.runArbiter(SkillsPanelAgent, SkillsPanelAgent, { score: 1 }),
    ).rejects.toThrow("not an @Arbiter");
  });
});
