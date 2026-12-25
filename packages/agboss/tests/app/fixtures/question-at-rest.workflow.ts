/** Trees that ask a person after their first step (#1859): the root itself, or a child of it that any instance runs. */
import type { ChannelAsk } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { Channel } from "../../../src/components/decorators.js";
import { Bool } from "../../../src/dto/index.js";
import {
  Action,
  Application,
  ChildPlacement,
  ExternalTask,
  Ttl,
  Workflow,
} from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { finishOf, NoteDto, queued, startOf, stepOf } from "./queued-child.workflow.js";

class GoesOnDto {
  @Bool({ prompt: "whether it goes on" })
  isApproved!: boolean;
}

@ExternalTask({
  name: "rest-external-task",
  description: "Asks whether the order goes on",
  input: NoteDto,
  output: GoesOnDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(365),
})
class RestExternalTask {}

@Channel({
  name: "rest-channel",
  description: "Waits for the answer",
  target: RestExternalTask,
  ttl: days(1),
})
class RestChannel {
  send(_ask: ChannelAsk<RestExternalTask>): Promise<ChannelOutcome<RestExternalTask>> {
    queued.ran.push("asked");
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Action({
  name: "decided-action",
  description: "Reads the answer",
  effect: "at-least-once",
  reason: "a test double: it only says that it ran",
  timeout: seconds(600),
  input: { decision: GoesOnDto },
})
class DecidedAction {
  execute(): void {
    queued.ran.push("decided");
  }
}

const FirstAction = stepOf("first");
const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

export const AskingRootStart = startOf("asking-root");
@Workflow({
  ...settings,
  name: "asking-root-workflow",
  flow: [
    onStart(AskingRootStart)
      .toAction(FirstAction)
      .toExternalTask(RestExternalTask)
      .toAction(DecidedAction)
      .toFinish(finishOf("asking-root")),
  ],
})
class AskingRootWorkflow {}

@Workflow({
  ...settings,
  placement: ChildPlacement.AnyWorker,
  name: "asking-leaf-workflow",
  flow: [
    onStart(startOf("asking-leaf"))
      .toAction(FirstAction)
      .toExternalTask(RestExternalTask)
      .toAction(DecidedAction)
      .toFinish(finishOf("asking-leaf")),
  ],
})
class AskingLeafWorkflow {}

export const AskingChildStart = startOf("asking-child");
@Workflow({
  ...settings,
  name: "asking-child-workflow",
  flow: [
    onStart(AskingChildStart)
      .toWorkflow(AskingLeafWorkflow)
      .toFinish(finishOf("asking-child")),
  ],
})
class AskingChildWorkflow {}

@Application({
  name: "question-at-rest-application",
  version: "1.0.0",
  workflows: [AskingRootWorkflow, AskingLeafWorkflow, AskingChildWorkflow],
  providers: [RestChannel],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class QuestionAtRestApplication {}
