import { Application } from "../../../src/application/application.js";
import { Channel, Injectable } from "../../../src/components/decorators.js";
import type { ChannelAsk, ChannelPollAsk } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import type { InputOf, OutputOf } from "../../../src/flow/generated-types.js";
import type { ActionHandler } from "../../../src/flow/handlers.js";
import { ExternalTask } from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, minutes, seconds, Ttl, type Milliseconds } from "../../../src/units/index.js";
import { ExpiryDecisionDto, ExpiryDoneDto, ExpiryOrderDto } from "./expiry.fixture.js";
import { TEST_BUDGETS } from "./budgets.js";
import { onStart } from "./paths.js";

/**
 * #1492 — a CI run an `@ExternalTask` waits for, asked of a channel that sends the job and polls its status: the
 * channel's `poll` is scripted by the test through `poll` below, reset per test. What the channel was asked is kept.
 */

/** What the scripted `poll` does for one call: the outcome, or what it throws. */
export type PollStep = (ask: ChannelPollAsk<PollCiExternalTask>) => unknown;

export const polls = {
  /** Every poll's ask, in order, with the instance that made it. */
  asked: [] as ChannelPollAsk<PollCiExternalTask>[],
  /** Every send's ask. */
  sent: [] as ChannelAsk<PollCiExternalTask>[],
  /** What the next polls do, one entry each; the last repeats. */
  script: [] as PollStep[],
  /** What the send returns. */
  sendOutcome: undefined as unknown,
  /** The actions the workflow ran. */
  recorded: [] as string[],
  /** How many times the port that writes ran. */
  writes: 0,
  /** Whether the next poll calls the port that writes (the read-only guard refuses it). */
  pollWrites: false,
};

export function resetPolls(): void {
  polls.asked.length = 0;
  polls.sent.length = 0;
  polls.script = [];
  polls.sendOutcome = undefined;
  polls.recorded.length = 0;
  polls.writes = 0;
  polls.pollWrites = false;
}

/** A port a poll may read through and may not write through. */
@Injectable({ effect: "writes-external" })
export class CiWritePort {
  dispatch(): string {
    polls.writes += 1;
    return "dispatched";
  }
}

@ExternalTask({
  name: "poll-ci-external-task",
  description: "Waits for a CI run",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(1),
})
export class PollCiExternalTask {}

/** The channel that sends the job and asks how it stands. */
@Channel({
  name: "poll-ci-channel",
  description: "Sends a CI job and polls its status",
  target: PollCiExternalTask,
  ttl: days(1),
  timeout: seconds(15),
  pollInterval: minutes(2),
  maxPollInterval: minutes(10),
  deps: [CiWritePort],
})
export class PollCiChannel {
  constructor(readonly write: CiWritePort) {}

  send(ask: ChannelAsk<PollCiExternalTask>): Promise<ReturnType<typeof ChannelOutcome.awaitReply>> {
    polls.sent.push(ask);
    const outcome = polls.sendOutcome ?? ChannelOutcome.awaitReply({ externalRef: "run-1" });
    return Promise.resolve(outcome as ReturnType<typeof ChannelOutcome.awaitReply>);
  }

  async poll(ask: ChannelPollAsk<PollCiExternalTask>): Promise<unknown> {
    polls.asked.push(ask);
    if (polls.pollWrites) return this.write.dispatch();
    const step = polls.script[Math.min(polls.asked.length - 1, polls.script.length - 1)];
    return step === undefined ? ChannelOutcome.awaitReply() : step(ask);
  }
}

@WorkflowFinish({ name: "poll-workflow-finish", description: "Done", output: ExpiryDoneDto })
export class PollWorkflowFinish {}

@Action({
  timeout: seconds(30),
  name: "record-poll-action",
  description: "Records the decision",
  effect: "read-only",
  input: { order: ExpiryOrderDto, decision: ExpiryDecisionDto },
  output: ExpiryDoneDto,
})
export class RecordPollAction implements ActionHandler<RecordPollAction> {
  execute({ order, decision }: InputOf<RecordPollAction>): Promise<OutputOf<RecordPollAction>> {
    const status = `${order.orderId}: ${decision.approved ? "passed" : "failed"}`;
    polls.recorded.push(status);
    return Promise.resolve({ status });
  }
}

@WorkflowStart({ name: "poll-workflow-start", description: "An order", input: ExpiryOrderDto })
export class PollWorkflowStart {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "poll-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(PollWorkflowStart)
      .toExternalTask(PollCiExternalTask)
      .toAction(RecordPollAction)
      .toFinish(PollWorkflowFinish),
  ],
})
export class PollWorkflow {}

@Application({
  name: "poll-application",
  version: "1.0.0",
  workflows: [PollWorkflow],
  budgets: TEST_BUDGETS,
  providers: [CiWritePort, PollCiChannel],
})
export class PollApplication {}

/** The wait the channel asks for after its send, and its interval, as the fixture declares them. */
export const POLL_INTERVAL: Milliseconds = minutes(2);
export const POLL_MAX: Milliseconds = minutes(10);
