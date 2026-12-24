/**
 * A tree that acts and calls a model before it waits in two branches: a child on any instance asks a question after an
 * action of its own, and an agent waits for the approval of one of the two tools it called. Everything that costs or acts is counted.
 */
import { Application } from "../../../src/application/application.js";
import { WorkflowStartTextDto, Text } from "../../../src/dto/index.js";
import { toAgent, toWorkflow } from "../../../src/flow/builder.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import {
  Action,
  Agent,
  ChildPlacement,
  Observer,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds, Ttl } from "../../../src/units/index.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** Everything of the tree that acts outside, and what its observer was told, in order. */
export const counted = { acts: [] as string[], told: [] as string[] };
export function resetCounted(): void {
  counted.acts.length = 0;
  counted.told.length = 0;
}

export class NoteDto {
  @Text({ prompt: "a note" })
  text!: string;
}
export class PaidDto {
  @Text({ prompt: "what was paid" })
  paid!: string;
}
const effect = {
  effect: "at-least-once",
  reason: "a test double: the test counts its runs",
} as const;

@Action({ timeout: seconds(30), name: "before-action", description: "Acts first", ...effect })
export class BeforeAction {
  execute(): void {
    counted.acts.push("before");
  }
}
@Action({ timeout: seconds(30), name: "child-action", description: "Acts first", ...effect })
export class ChildAction {
  execute(): void {
    counted.acts.push("child");
  }
}
@Tool({ name: "read-tool", description: "Reads", ...effect, input: NoteDto, output: NoteDto })
export class ReadTool {
  execute(input: NoteDto): NoteDto {
    counted.acts.push("read");
    return input;
  }
}
@Tool({
  name: "pay-tool",
  description: "Pays",
  ...effect,
  approval: OwnerToolApproval,
  input: NoteDto,
  output: NoteDto,
})
export class PayTool {
  execute(input: NoteDto): NoteDto {
    counted.acts.push("pay");
    return input;
  }
}
@Agent({
  name: "payer-agent",
  description: "Reads and pays",
  prompt: inline("Do what you are asked."),
  tools: [ReadTool, PayTool],
  model: "test/payer",
  input: { message: WorkflowStartTextDto },
  output: PaidDto,
})
export class PayerAgent {}

@ExternalTask({
  name: "asked-external-task",
  description: "The question",
  input: WorkflowStartTextDto,
  output: NoteDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class AskedTask {}
@Channel({ name: "asked-channel", description: "Asks", target: AskedTask, ttl: days(1) })
export class AskedChannel {
  send(): Promise<ChannelOutcome<AskedTask>> {
    counted.acts.push("ask");
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Action({
  timeout: seconds(30),
  name: "both-action",
  description: "Both branches",
  ...effect,
  input: { note: NoteDto, paid: PaidDto },
  output: PaidDto,
})
export class BothAction {
  execute({ paid }: { note: NoteDto; paid: PaidDto }): PaidDto {
    counted.acts.push("both");
    return paid;
  }
}

@Observer()
export class CountingObserver {
  onExecutionPause(): void {
    counted.told.push("pause");
  }
  onExecutionResume(): void {
    counted.told.push("resume");
  }
}

const base = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 3 } },
};

@WorkflowStart({
  name: "asking-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class AskingStart {}
@WorkflowFinish({ name: "asking-workflow-finish", description: "The reply", output: NoteDto })
export class AskingFinish {}
@Workflow({
  ...base,
  name: "asking-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(AskingStart).toAction(ChildAction).toExternalTask(AskedTask).toFinish(AskingFinish),
  ],
})
export class AskingWorkflow {}

@WorkflowStart({
  name: "unmatched-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class UnmatchedStart {}
@WorkflowFinish({ name: "unmatched-workflow-finish", description: "The replies", output: PaidDto })
export class UnmatchedFinish {}
@Workflow({
  ...base,
  name: "unmatched-workflow",
  flow: [
    onStart(UnmatchedStart)
      .toAction(BeforeAction)
      .inParallel([toWorkflow(AskingWorkflow), toAgent(PayerAgent)])
      .join()
      .toAction(BothAction)
      .toFinish(UnmatchedFinish),
  ],
})
export class UnmatchedWorkflow {}

@Application({
  name: "unmatched-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [UnmatchedWorkflow],
  providers: [AskedChannel],
  observers: [CountingObserver],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class UnmatchedApplication {}
