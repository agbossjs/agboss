/**
 * #1571 AC1: an application whose hold policy asks for a missing input assembles the built-in `HoldMissingInputTask` as
 * a pause target of the workflows that ask — served by the listed `@Channel` — and starts; one whose policy does not,
 * has none (the 0.1.3 hold). Its resume snapshot marks the nodes that may rest at an ask.
 */
import { describe, expect, it } from "vitest";
import { Action } from "../../src/flow/decorators/action.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import { describedDataOf } from "../../src/describe/describe-data.js";
import { applicationOf } from "../../src/application/assemble.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Application,
  Channel,
  ChannelOutcome,
  HoldMissingInputTask,
  HoldReason,
} from "../../src/index.js";
import { Ttl, days, minutes, seconds } from "../../src/units/index.js";
import { onStart } from "../helpers/flow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { HOLD_MISSING_INPUT_TARGET } from "../../src/channels/hold-targets.js";
import type { Class } from "../../src/components/injection.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

@WorkflowStart({ name: "ask-asm-workflow-start", description: "x", input: WorkflowStartTextDto })
class AskStart {}

@WorkflowFinish({
  name: "ask-asm-workflow-finish",
  description: "x",
  output: WorkflowFinishTextDto,
})
class AskFinish {}

@Action({
  name: "ask-asm-action",
  description: "x",
  effect: "read-only",
  timeout: seconds(5),
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
class AskAction {
  execute(): WorkflowFinishTextDto {
    return { text: "done" };
  }
}

@Workflow({
  name: "ask-asm-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(AskStart).toAction(AskAction).toFinish(AskFinish)],
})
class AskWorkflow {}

@Channel({ name: "ask-asm-ops-channel", target: HoldMissingInputTask, ttl: days(1) })
class OpsChannel {
  send(): Promise<ChannelOutcome<typeof HoldMissingInputTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

const applicationWith = (holdPolicy: object | undefined): Class => {
  @Application({
    name: "ask-asm-application",
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [AskWorkflow],
    providers: [OpsChannel],
    budgets: TEST_BUDGETS,
    ...(holdPolicy === undefined ? {} : { holdPolicy }),
  })
  class MadeApplication {}
  return MadeApplication;
};

const ask = {
  [HoldReason.RequiredInputMissing]: { ask: { channel: OpsChannel, timeout: minutes(30) } },
};

describe("#1571 AC1: the ask is assembled where the policy says", () => {
  it("a workflow under an ask has the resolved policy, the target and the snapshot mark", async () => {
    const assembled = await applicationOf(applicationWith(ask));
    const [workflow] = assembled.workflows;
    const [described] = describedDataOf(assembled, "").workflows;

    expect(workflow?.askMissingInput).toMatchObject({ enabled: true, channel: OpsChannel });
    expect(described?.resumeContracts.nodes["ask-asm-action"]?.askMissingInput).toBe(true);
    expect(described?.holdAsk).toEqual({
      enabled: true,
      channel: "ask-asm-ops-channel",
      assignees: [],
      timeout: minutes(30),
    });
  });

  it("without a policy it has none, and no node is marked", async () => {
    const assembled = await applicationOf(applicationWith(undefined));
    const [workflow] = assembled.workflows;
    const [described] = describedDataOf(assembled, "").workflows;

    expect(workflow?.askMissingInput).toBeUndefined();
    expect(described?.resumeContracts.nodes["ask-asm-action"]?.askMissingInput).toBeUndefined();
    expect(described?.holdAsk).toEqual({ enabled: false, assignees: [] });
  });

  it("the target is named as the pause records name it", () => {
    expect(HOLD_MISSING_INPUT_TARGET).toBe("agboss-hold-missing-input");
  });
});
