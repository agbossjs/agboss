import { Application } from "../../../../src/application/application.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { scheduleWith, SlotWorkflow } from "../../../schedules/fixtures/firing.application.js";
import { VariantWorkflow } from "./variant.application.js";

/** The variants' application with a workflow that a schedule starts every five minutes; its profiles are the ones in `config/`. */
@Application({
  name: "variant-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [VariantWorkflow, SlotWorkflow],
  schedules: [scheduleWith()],
  budgets: TEST_BUDGETS,
})
export class ScheduledVariantApplication {}
