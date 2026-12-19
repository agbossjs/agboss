import { Application } from "../../../src/application/application.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { Channel, ExternalTask } from "../../../src/index.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, hours, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "./budgets.js";
import {
  ExpiryDecisionDto,
  ExpiryOrderDto,
  ExpiryWorkflowFinish,
  RecordExpiryAction,
} from "./expiry.fixture.js";
import { onStart, toAction, toExternalTask } from "./paths.js";

/** #886: an owner's question a reassignment may move, its workflow and application (a fixture, so `check:types` types its start). */

/** An owner's question a reassignment may move: two hours. */
@ExternalTask({
  name: "movable-external-task",
  description: "An owner's question that may be moved",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(2),
})
export class MovableExternalTask {
  permitReassign(): boolean {
    return true;
  }
}

@Channel({
  name: "movable-channel",
  description: "Waits for the owner",
  target: MovableExternalTask,
  ttl: days(1),
})
export class MovableChannel {
  send(): Promise<ChannelOutcome<MovableExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@WorkflowStart({ name: "movable-workflow-start", description: "An order", input: ExpiryOrderDto })
export class MovableWorkflowStart {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "movable-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(MovableWorkflowStart)
      .toExternalTask(MovableExternalTask)
      .toAction(RecordExpiryAction)
      .toFinish(ExpiryWorkflowFinish),
  ],
})
export class MovableWorkflow {}

@Application({
  name: "movable-application",
  version: "1.0.0",
  workflows: [MovableWorkflow],
  budgets: TEST_BUDGETS,
  providers: [MovableChannel],
})
export class MovableApplication {}
