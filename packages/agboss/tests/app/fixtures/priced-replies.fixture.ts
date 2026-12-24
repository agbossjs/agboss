/** A workflow that asks two questions, each answered by a reply a priced model reads: as a root, as a child, and as the child of a child on any instance. */
import { Application } from "../../../src/application/application.js";
import { ChannelInterpreter } from "../../../src/channels/channel-interpreter.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Bool, Text } from "../../../src/dto/index.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { ChildPlacement, inline } from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";

export class PricedOrderDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class PricedFirstDto {
  @Bool({ prompt: "whether the first question is approved" })
  first!: boolean;
}

export class PricedSecondDto {
  @Bool({ prompt: "whether the second question is approved" })
  second!: boolean;
}

const reader = {
  description: "Reads a reply",
  model: "test/reply-reader",
  prompt: inline("Read the reply."),
};

@ChannelInterpreter({ ...reader, name: "priced-first-interpreter" })
export class PricedFirstInterpreter {}

@ChannelInterpreter({ ...reader, name: "priced-second-interpreter" })
export class PricedSecondInterpreter {}

const question = {
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
};

@ExternalTask({
  ...question,
  name: "priced-first-external-task",
  description: "The first question",
  input: PricedOrderDto,
  output: PricedFirstDto,
  channelInterpreter: PricedFirstInterpreter,
})
export class PricedFirstTask {}

@ExternalTask({
  ...question,
  name: "priced-second-external-task",
  description: "The second question",
  input: PricedFirstDto,
  output: PricedSecondDto,
  channelInterpreter: PricedSecondInterpreter,
})
export class PricedSecondTask {}

const start = { description: "An order", input: PricedOrderDto };
const finish = { description: "Both answered", output: PricedSecondDto };
const workflow = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
};

@WorkflowStart({ ...start, name: "priced-questions-workflow-start" })
export class PricedQuestionsStart {}
@WorkflowFinish({ ...finish, name: "priced-questions-workflow-finish" })
export class PricedQuestionsFinish {}

@Workflow({
  ...workflow,
  name: "priced-questions-workflow",
  flow: [
    onStart(PricedQuestionsStart)
      .toExternalTask(PricedFirstTask)
      .toExternalTask(PricedSecondTask)
      .toFinish(PricedQuestionsFinish),
  ],
})
export class PricedQuestionsWorkflow {}

@WorkflowStart({ ...start, name: "priced-parent-workflow-start" })
export class PricedParentStart {}
@WorkflowFinish({ ...finish, name: "priced-parent-workflow-finish" })
export class PricedParentFinish {}

/** The questions are asked in a child, in this workflow's own process; as a child itself it runs on any instance. */
@Workflow({
  ...workflow,
  name: "priced-parent-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(PricedParentStart).toWorkflow(PricedQuestionsWorkflow).toFinish(PricedParentFinish),
  ],
})
export class PricedParentWorkflow {}

@WorkflowStart({ ...start, name: "priced-grandparent-workflow-start" })
export class PricedGrandparentStart {}
@WorkflowFinish({ ...finish, name: "priced-grandparent-workflow-finish" })
export class PricedGrandparentFinish {}

@Workflow({
  ...workflow,
  name: "priced-grandparent-workflow",
  flow: [
    onStart(PricedGrandparentStart)
      .toWorkflow(PricedParentWorkflow)
      .toFinish(PricedGrandparentFinish),
  ],
})
export class PricedGrandparentWorkflow {}

@Application({
  name: "priced-replies-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [PricedQuestionsWorkflow, PricedParentWorkflow, PricedGrandparentWorkflow],
  budgets: TEST_BUDGETS,
  defaults: { workflows: { placement: ChildPlacement.CurrentProcess } },
})
export class PricedRepliesApplication {}
