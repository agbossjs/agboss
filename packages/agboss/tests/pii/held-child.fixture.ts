/** A parent whose child waits for an answer, on SQLite with a PII key (#1925, #1926): each has a checkpoint of its own, sealed. */
import { Application } from "../../src/application/application.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { Action, Idempotency, Workflow, WorkflowFinish, WorkflowStart } from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds, Ttl } from "../../src/units/index.js";
import { AnswerDto, FirstChannel, FirstTask } from "../app/fixtures/shared-thread.fixture.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { ContactPiiPolicy } from "./pii.fixture.js";

export const HELD_CHILD_KEY = "HELD_CHILD_PII_SECRET";
/** How long a tree is held before the hold policy cancels it. */
export const HELD_TTL = hours(1);
/** What the parent reserved before its child, and what was given back. Reset per test. */
export const reserved = { done: 0, undone: 0 };

@Action({
  timeout: seconds(5),
  name: "held-release-action",
  description: "Gives the reservation back",
  effect: "idempotent",
  deps: [Idempotency],
})
class HeldReleaseAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await this.idempotency.runOnce({
      name: "release",
      ttl: hours(24),
      execute: () => {
        reserved.undone += 1;
        return { done: true };
      },
    });
  }
}
@Action({
  timeout: seconds(5),
  name: "held-reserve-action",
  description: "Reserves",
  effect: "at-least-once",
  reason: "a test double: the test counts its runs",
  compensateWith: HeldReleaseAction,
})
class HeldReserveAction {
  execute(): Promise<void> {
    reserved.done += 1;
    return Promise.resolve();
  }
}

@WorkflowStart({
  name: "held-child-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
class HeldChildStart {}
@WorkflowFinish({ name: "held-child-workflow-finish", description: "Done", output: AnswerDto })
class HeldChildFinish {}
@Workflow({
  name: "held-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(HeldChildStart).toExternalTask(FirstTask).toFinish(HeldChildFinish)],
})
class HeldChildWorkflow {}

@WorkflowStart({
  name: "held-parent-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class HeldParentStart {}
@WorkflowFinish({ name: "held-parent-workflow-finish", description: "Done", output: AnswerDto })
class HeldParentFinish {}
@Workflow({
  name: "held-parent-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(HeldParentStart)
      .toAction(HeldReserveAction)
      .toWorkflow(HeldChildWorkflow)
      .toFinish(HeldParentFinish),
  ],
})
class HeldParentWorkflow {}

@Application({
  name: "held-child-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({
    pii: { secret: HELD_CHILD_KEY, previous: `${HELD_CHILD_KEY}_PREVIOUS` },
  }),
  workflows: [HeldParentWorkflow],
  piiPolicies: [ContactPiiPolicy],
  providers: [FirstChannel, RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
  holdPolicy: { [HoldReason.RestoredValueInvalid]: { autoLift: false, ttl: HELD_TTL } },
})
export class HeldChildApplication {}
