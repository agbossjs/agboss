/**
 * A question that waits in a child on any instance, one or two levels down (the lower one in its parent's process), and
 * can be given to another desk: its pause is reassigned, the interrupt keeps the id it had.
 */
import { Application } from "../../../src/application/application.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { ChannelSelector } from "../../../src/channels/channel-selector.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import { Bool, Text } from "../../../src/dto/index.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { ChildPlacement } from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

export class MovedOrderDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}
export class MovedAnswerDto {
  @Bool({ prompt: "whether it is approved" })
  isApproved!: boolean;
}

@ExternalTask({
  name: "moved-external-task",
  description: "The question of a desk",
  input: MovedOrderDto,
  output: MovedAnswerDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class MovedTask {}

abstract class DeskChannelBase {
  send(): Promise<ChannelOutcome<MovedTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}
@Channel({ name: "desk-one-channel", description: "Asks", target: MovedTask, ttl: days(1) })
export class DeskOneChannel extends DeskChannelBase {}
@Channel({ name: "desk-two-channel", description: "Asks", target: MovedTask, ttl: days(1) })
export class DeskTwoChannel extends DeskChannelBase {}
@ChannelSelector({
  timeout: seconds(30),
  name: "moved-desk-selector",
  description: "The first desk",
  target: MovedTask,
})
export class MovedDeskSelector {
  selectChannel(): typeof DeskOneChannel {
    return DeskOneChannel;
  }
}

const base = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
};
const start = { description: "An order", input: MovedOrderDto };
const finish = { description: "Done", output: MovedAnswerDto };

@WorkflowStart({ name: "moved-workflow-start", ...start })
export class MovedStart {}
@WorkflowFinish({ name: "moved-workflow-finish", ...finish })
export class MovedFinish {}
@Workflow({
  ...base,
  name: "moved-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [onStart(MovedStart).toExternalTask(MovedTask).toFinish(MovedFinish)],
})
export class MovedWorkflow {}

@WorkflowStart({ name: "moved-near-workflow-start", ...start })
export class MovedNearStart {}
@WorkflowFinish({ name: "moved-near-workflow-finish", ...finish })
export class MovedNearFinish {}
/** The same question, in its parent's process. */
@Workflow({
  ...base,
  name: "moved-near-workflow",
  placement: ChildPlacement.CurrentProcess,
  flow: [onStart(MovedNearStart).toExternalTask(MovedTask).toFinish(MovedNearFinish)],
})
export class MovedNearWorkflow {}

@WorkflowStart({ name: "moved-middle-workflow-start", ...start })
export class MovedMiddleStart {}
@WorkflowFinish({ name: "moved-middle-workflow-finish", ...finish })
export class MovedMiddleFinish {}
@Workflow({
  ...base,
  name: "moved-middle-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [onStart(MovedMiddleStart).toWorkflow(MovedNearWorkflow).toFinish(MovedMiddleFinish)],
})
export class MovedMiddleWorkflow {}

@WorkflowStart({ name: "moved-root-workflow-start", ...start })
export class MovedRootStart {}
@WorkflowFinish({ name: "moved-root-workflow-finish", ...finish })
export class MovedRootFinish {}
@Workflow({
  ...base,
  name: "moved-root-workflow",
  flow: [onStart(MovedRootStart).toWorkflow(MovedWorkflow).toFinish(MovedRootFinish)],
})
export class MovedRootWorkflow {}

@WorkflowStart({ name: "moved-deep-workflow-start", ...start })
export class MovedDeepStart {}
@WorkflowFinish({ name: "moved-deep-workflow-finish", ...finish })
export class MovedDeepFinish {}
@Workflow({
  ...base,
  name: "moved-deep-workflow",
  flow: [onStart(MovedDeepStart).toWorkflow(MovedMiddleWorkflow).toFinish(MovedDeepFinish)],
})
export class MovedDeepWorkflow {}

@WorkflowStart({ name: "moved-relay-workflow-start", ...start })
export class MovedRelayStart {}
@WorkflowFinish({ name: "moved-relay-workflow-finish", ...finish })
export class MovedRelayFinish {}
/** A child on any instance whose own child is on any instance too: it queues the answer once more. */
@Workflow({
  ...base,
  name: "moved-relay-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [onStart(MovedRelayStart).toWorkflow(MovedWorkflow).toFinish(MovedRelayFinish)],
})
export class MovedRelayWorkflow {}

@WorkflowStart({ name: "moved-far-workflow-start", ...start })
export class MovedFarStart {}
@WorkflowFinish({ name: "moved-far-workflow-finish", ...finish })
export class MovedFarFinish {}
@Workflow({
  ...base,
  name: "moved-far-workflow",
  flow: [onStart(MovedFarStart).toWorkflow(MovedRelayWorkflow).toFinish(MovedFarFinish)],
})
export class MovedFarWorkflow {}

@Application({
  name: "moved-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [MovedRootWorkflow, MovedDeepWorkflow, MovedFarWorkflow],
  providers: [DeskOneChannel, DeskTwoChannel, MovedDeskSelector],
  budgets: TEST_BUDGETS,
})
export class MovedApplication {}
