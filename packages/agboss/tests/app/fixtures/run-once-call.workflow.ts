import { Application } from "../../../src/application/application.js";
import {
  Action,
  Idempotency,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { OwnTreeWorkflow, SeatDto } from "./own-tree-call.workflow.js";

/** #1894: an action whose `Idempotency.runOnce` calls the application, and tries once more when it is refused. */
export const runOnceCall: {
  /** What `execute` does, each time it runs. */
  inside: () => Promise<unknown>;
  /** The error of each attempt. */
  readonly errors: unknown[];
} = { inside: () => Promise.resolve(), errors: [] };

@Action({
  timeout: minutes(1),
  name: "run-once-call-action",
  description: "Calls the application inside runOnce",
  effect: "idempotent",
  deps: [Idempotency],
})
export class RunOnceCallAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    for (const _attempt of [1, 2])
      await this.idempotency
        .runOnce({
          name: "book",
          ttl: hours(24),
          execute: async () => {
            await runOnceCall.inside();
            return { done: true };
          },
        })
        .catch((error: unknown) => runOnceCall.errors.push(error));
  }
}

@WorkflowStart({ name: "run-once-workflow-start", description: "The seat wanted", input: SeatDto })
export class RunOnceStart {}

@WorkflowFinish({ name: "run-once-workflow-finish", description: "The seat", output: SeatDto })
export class RunOnceFinish {}

@Workflow({
  name: "run-once-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(RunOnceStart)
    .toAction(RunOnceCallAction)
    .toFinish(RunOnceFinish)],
})
export class RunOnceWorkflow {}

const COMMON = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [OwnTreeWorkflow, RunOnceWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
};

@Application({ name: "run-once-application", ...COMMON })
export class RunOnceApplication {}

@Application({ name: "run-once-sqlite-application", ...COMMON, storage: sqliteTestStorage() })
export class SqliteRunOnceApplication {}
