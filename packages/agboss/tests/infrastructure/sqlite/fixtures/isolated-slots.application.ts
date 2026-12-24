import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { IsolatedNestedRootWorkflow } from "./isolated-trees.application.js";
import { IsolatedProcessStorage } from "./isolated-worker.application.js";

/** A chain of three `IsolatedWorker` children on an instance of two step slots: each waiting process leaves its slot to the next one. */
@Application({
  name: "isolated-slots-application",
  version: "1.0.0",
  workflows: [IsolatedNestedRootWorkflow],
  isolatedWorker: { entry: import.meta.url },
  executionLimits: { maxConcurrentSteps: 2 },
  budgets: TEST_BUDGETS,
  storage: IsolatedProcessStorage,
})
export class IsolatedSlotsApplication {}

export default IsolatedSlotsApplication;
