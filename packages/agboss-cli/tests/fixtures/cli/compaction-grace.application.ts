import { Application } from "../../../../agboss/src/index.js";
import { hours } from "../../../../agboss/src/units/index.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";

/** `agboss gate check` fixture (#865 AC1, decisions 35 & 114): 24 h payload grace window. */
@Application({
  modelProvider: TestModelProvider,
  name: "compaction-grace-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  budgets: TEST_BUDGETS,
  retention: {
    fullPayloadGraceWindow: hours(24),
  },
})
export class CompactionGraceApplication {}

export { TestWorkflow };
