import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { JobSearch, RunIds } from "../../app/fixtures/run-input.workflow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/** #1614 AC5: a job search application whose log the test reads: roots are queued on it and its queue gauges read. */
@Application({
  name: "root-queue-metrics-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [JobSearch],
  observers: [RunIds],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
})
export class RootQueueMetricsApplication {}
