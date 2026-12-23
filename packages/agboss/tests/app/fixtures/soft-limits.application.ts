import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Observer,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
  type ExecutionSoftLimitExceededEvent,
  type Tracked,
} from "../../../src/index.js";
import { RecordingLogger } from "../../helpers/log.js";
import { hours, seconds, days } from "../../../src/units/index.js";
import { Application } from "../../../src/application/application.js";
import type { VirtualClock } from "../../../src/testing/clock.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction } from "../../helpers/flow.js";

/**
 * #1550 — a workflow whose action takes as long as the test says on its `VirtualClock`: the figures of
 * each run are the test's own. `pace` is what the next run waits.
 */
export const pace = {
  clock: undefined as VirtualClock | undefined,
  next: seconds(1),
};

/** The soft-limit events the observer saw. */
export const softSeen: ExecutionSoftLimitExceededEvent[] = [];

@Observer()
export class SoftLimitObserver {
  onExecutionSoftLimitExceeded(event: ExecutionSoftLimitExceededEvent): void {
    softSeen.push(event);
  }
}

interface Message {
  readonly message: Tracked<WorkflowStartTextDto>;
}

@Action({
  name: "paced-action",
  description: "Takes as long as the test says",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  timeout: seconds(600),
})
export class PacedAction {
  async execute(input: Message): Promise<WorkflowFinishTextDto> {
    // in steps: a lease is renewed on the clock as it passes, one jump past its time would lose it
    for (let second = 0; second < pace.next / 1000; second += 1)
      await pace.clock?.advance(seconds(1));
    return { text: input.message.text };
  }
}

@WorkflowStart({
  name: "paced-workflow-start",
  description: "A text",
  input: WorkflowStartTextDto,
})
export class PacedStart {}

@WorkflowFinish({
  name: "paced-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
export class PacedFinish {}

@Workflow({
  name: "paced-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  softLimits: { exceedP99Factor: 1.5 },
  flow: [onStart(PacedStart).toAction(PacedAction).toFinish(PacedFinish)],
})
export class PacedWorkflow {}

@Application({
  name: "paced-application",
  version: "1.0.0",
  workflows: [PacedWorkflow],
  retention: { executionRecords: hours(24) },
  observers: [SoftLimitObserver],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
})
export class PacedApplication {}

@Workflow({
  name: "ceiling-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  softLimits: { maxExpectedDuration: seconds(5) },
  flow: [onStart(PacedStart).toAction(PacedAction).toFinish(PacedFinish)],
})
export class CeilingWorkflow {}

/** No history is kept: the window and the soft limits still work. */
@Application({
  name: "ceiling-application",
  version: "1.0.0",
  workflows: [CeilingWorkflow],
  budgets: TEST_BUDGETS,
})
export class CeilingApplication {}
