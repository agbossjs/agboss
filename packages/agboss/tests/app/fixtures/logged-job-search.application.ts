import { Application } from "../../../src/application/application.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { RecordingLogger } from "../../helpers/log.js";
import { JobSearch } from "./run-input.workflow.js";

/** The job search with its log kept (`helpers/log.ts`). */
@Application({
  name: "job-search-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [JobSearch],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
})
export class LoggedJobSearchApplication {}
