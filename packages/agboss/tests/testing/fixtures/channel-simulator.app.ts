import { Application } from "../../../src/application/application.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import {
  ChannelInterpretation,
  ChannelInterpreter,
} from "../../../src/channels/channel-interpreter.js";
import type { AnswerPermissionContext } from "../../../src/channels/pause-contexts.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel, Injectable } from "../../../src/components/decorators.js";
import { WorkingCalendar, WorkingWeek, type WorkingCalendarContext } from "../../../src/index.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { Ttl } from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, minutes, seconds, workHours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  ExpiryDecisionDto,
  ExpiryDoneDto,
  ExpiryOrderDto,
} from "../../flow/fixtures/expiry.fixture.js";
import { onStart } from "../../flow/fixtures/paths.js";
import { TEL_AVIV } from "../../calendar/helpers.js";

/**
 * #1622 AC5: an application whose approval desk is served by vendor channels — channels that need a client
 * whose constructor must never run in a test — over a target with a working calendar (Tel Aviv, Sunday to
 * Thursday), a reminder, an interpreter, `permitAnswer`, and an escalation target on a channel of its own.
 */

/** What the vendor channels did: a test that simulates the channels builds none and sends nothing. */
export const vendor = { channelsBuilt: 0, sent: 0 };

/** The vendor's API client: the channels' dependency. */
@Injectable()
export class VendorClient {
  readonly name = "vendor";
}

/** The calendar of the desk: Sunday to Thursday, 09:00–18:00, lunch 13:00–14:00. */
@WorkingCalendar({ name: "desk-working-calendar" })
export class DeskCalendar {
  async addWorkingTime(request: WorkingCalendarContext): Promise<Date> {
    return await WorkingWeek.of(TEL_AVIV).addWorkingTime(request);
  }
}

@ChannelInterpreter({ name: "desk-reply-interpreter", description: "Reads yes or no" })
export class DeskReplyInterpreter {
  interpret(input: { readonly reply: string }): ChannelInterpretation<{ approved: boolean }> {
    if (/^yes\b/i.test(input.reply.trim()))
      return ChannelInterpretation.understood({ approved: true });
    if (/^no\b/i.test(input.reply.trim()))
      return ChannelInterpretation.understood({ approved: false });
    return ChannelInterpretation.notUnderstood(`"${input.reply}" is neither yes nor no`);
  }
}

@ExternalTask({
  name: "escalated-external-task",
  description: "The lead's desk, after a reassignment",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: workHours(4),
  calendar: DeskCalendar,
  channelInterpreter: DeskReplyInterpreter,
})
export class EscalatedExternalTask {
  permitAnswer(): boolean {
    return true;
  }
}

@ExternalTask({
  name: "desk-external-task",
  description: "An order the desk approves within two working hours",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: workHours(2),
  remindBefore: workHours(1),
  calendar: DeskCalendar,
  channelInterpreter: DeskReplyInterpreter,
  escalatesTo: [EscalatedExternalTask],
})
export class DeskExternalTask {
  permitAnswer(ctx: AnswerPermissionContext<DeskExternalTask>): boolean {
    return ctx.actor !== undefined && ctx.actor.id !== "intruder";
  }

  permitReassign(): boolean {
    return true;
  }

  permitTimeoutChange(): boolean {
    return true;
  }
}

/** The vendor channel of the desk: its options are the ones a simulated channel must keep. */
@Channel({
  name: "desk-vendor-channel",
  description: "Posts the desk's cards through the vendor's API",
  target: DeskExternalTask,
  ttl: days(2),
  timeout: seconds(20),
  pollInterval: minutes(2),
  deps: [VendorClient],
})
export class DeskVendorChannel {
  constructor(private readonly client: VendorClient) {
    vendor.channelsBuilt += 1;
  }

  send(): Promise<ChannelOutcome<DeskExternalTask>> {
    vendor.sent += 1;
    return Promise.resolve(ChannelOutcome.awaitReply({ externalRef: this.client.name }));
  }

  poll(): Promise<ChannelOutcome<DeskExternalTask>> {
    vendor.sent += 1;
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Channel({
  name: "escalated-vendor-channel",
  description: "Posts the lead's cards through the vendor's API",
  target: EscalatedExternalTask,
  ttl: days(2),
  deps: [VendorClient],
})
export class EscalatedVendorChannel {
  constructor(private readonly client: VendorClient) {
    vendor.channelsBuilt += 1;
  }

  send(): Promise<ChannelOutcome<EscalatedExternalTask>> {
    vendor.sent += 1;
    return Promise.resolve(ChannelOutcome.awaitReply({ externalRef: this.client.name }));
  }
}

@WorkflowStart({
  name: "desk-order-workflow-start",
  description: "An order",
  input: ExpiryOrderDto,
})
export class DeskOrderStart {}

@WorkflowFinish({ name: "desk-order-workflow-finish", description: "Done", output: ExpiryDoneDto })
export class DeskOrderFinish {}

@Action({
  timeout: seconds(30),
  name: "record-desk-action",
  description: "Records the desk's decision",
  effect: "read-only",
  input: { order: ExpiryOrderDto, decision: ExpiryDecisionDto },
  output: ExpiryDoneDto,
})
export class RecordDeskAction {
  execute({
    order,
    decision,
  }: {
    order: ExpiryOrderDto;
    decision: ExpiryDecisionDto;
  }): Promise<ExpiryDoneDto> {
    return Promise.resolve({
      status: `${order.orderId}: ${decision.approved ? "approved" : "refused"}`,
    });
  }
}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "desk-order-workflow",
  version: "1.0.0",
  historyTtl: Ttl.None,
  flow: [
    onStart(DeskOrderStart)
      .toExternalTask(DeskExternalTask)
      .toAction(RecordDeskAction)
      .toFinish(DeskOrderFinish),
  ],
})
export class DeskOrderWorkflow {}

@Application({
  name: "desk-vendor-application",
  version: "1.0.0",
  workflows: [DeskOrderWorkflow],
  providers: [
    DeskVendorChannel,
    EscalatedVendorChannel,
    VendorClient,
    DeskCalendar,
    DeskReplyInterpreter,
  ],
  budgets: TEST_BUDGETS,
})
export class DeskVendorApplication {}
