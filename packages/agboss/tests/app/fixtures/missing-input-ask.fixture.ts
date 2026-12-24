/**
 * #1571: an order paid after a gate, whose payer reads three values — the order, a note and the gate's decision. A test
 * removes the order and the note from the checkpoint at the gate (what a deployment that never produced them leaves),
 * so the payer's visit lacks two required inputs and the hold policy asks a person for both.
 */
import { Application } from "../../../src/application/application.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import type { ChannelAsk } from "../../../src/channels/channel-handler.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import { Bool, Integer, Text } from "../../../src/dto/index.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Metadata, type ValueMetadata } from "../../../src/flow/metadata.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { HoldMissingInputTask, HoldReason } from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, hours, minutes, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../flow/fixtures/paths.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** What the asks and the payer saw, reset per test. */
export const asked = {
  sent: [] as ChannelAsk<typeof HoldMissingInputTask>[],
  paid: [] as unknown[],
  /** Where the payer's order came from, as `Metadata` tells it. */
  orderMetadata: [] as (ValueMetadata | undefined)[],
  /** How the ask channel answers its sends: wait for a reply unless a test says otherwise. */
  sendOutcome: undefined as (() => unknown) | undefined,
  /** What the ask channel's poll answers; unset: still waiting. */
  pollOutcome: undefined as
    ((ask?: { readonly refusedCandidateIds?: readonly string[] }) => unknown) | undefined,
  polled: 0,
};

export function resetAsked(): void {
  asked.sent.length = 0;
  asked.paid.length = 0;
  asked.orderMetadata.length = 0;
  asked.sendOutcome = undefined;
  asked.pollOutcome = undefined;
  asked.polled = 0;
}

export class AskStartDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class AskOrderDto {
  @Text({ prompt: "the order id" })
  orderId!: string;

  @Integer({ prompt: "the amount", min: 0 })
  amount!: number;
}

export class AskNoteDto {
  @Text({ prompt: "a note to the payer" })
  note!: string;
}

export class AskGateDto {
  @Bool({ prompt: "whether the gate passed" })
  approved!: boolean;
}

export class AskDoneDto {
  @Text({ prompt: "what was paid" })
  status!: string;
}

@WorkflowStart({ name: "ask-e2e-workflow-start", description: "An order", input: AskStartDto })
export class AskE2eStart {}

@WorkflowFinish({ name: "ask-e2e-workflow-finish", description: "Paid", output: AskDoneDto })
export class AskE2eFinish {}

@Action({
  timeout: seconds(30),
  name: "ask-e2e-order-action",
  description: "Prices the order",
  effect: "read-only",
  input: { start: AskStartDto },
  output: AskOrderDto,
})
export class AskOrderAction {
  execute({ start }: { start: AskStartDto }): AskOrderDto {
    return { orderId: start.orderId, amount: 10 };
  }
}

@Action({
  timeout: seconds(30),
  name: "ask-e2e-note-action",
  description: "Writes a note",
  effect: "read-only",
  input: { order: AskOrderDto },
  output: AskNoteDto,
})
export class AskNoteAction {
  execute({ order }: { order: AskOrderDto }): AskNoteDto {
    return { note: `pay ${order.orderId}` };
  }
}

@ExternalTask({
  name: "ask-e2e-gate-external-task",
  description: "A gate before the payment",
  input: AskStartDto,
  output: AskGateDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
export class AskGateTask {}

/** Pays and writes nothing: what the ask supplied stays in the scope for the receipt only through the visit's kept scope. */
@Action({
  timeout: seconds(30),
  name: "ask-e2e-pay-action",
  description: "Pays the order",
  effect: "read-only",
  input: { order: AskOrderDto, note: AskNoteDto, decision: AskGateDto },
})
export class AskPayAction {
  execute(input: { order: AskOrderDto; note: AskNoteDto; decision: AskGateDto }): void {
    asked.orderMetadata.push(Metadata.of(input.order));
    asked.paid.push({ order: input.order, note: input.note, decision: input.decision });
  }
}

@Action({
  timeout: seconds(30),
  name: "ask-e2e-receipt-action",
  description: "Writes the receipt from what the payer read",
  effect: "read-only",
  input: { order: AskOrderDto, note: AskNoteDto },
  output: AskDoneDto,
})
export class AskReceiptAction {
  execute(input: { order: AskOrderDto; note: AskNoteDto }): AskDoneDto {
    return { status: `${input.order.orderId}: ${input.note.note}` };
  }
}

@Workflow({
  name: "ask-e2e-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [
    onStart(AskE2eStart)
      .toAction(AskOrderAction)
      .toAction(AskNoteAction)
      .toExternalTask(AskGateTask)
      .toAction(AskPayAction)
      .toAction(AskReceiptAction)
      .toFinish(AskE2eFinish),
  ],
})
export class AskE2eWorkflow {}

@Channel({
  name: "ask-e2e-ops-channel",
  description: "Asks the desk for a missing input",
  target: HoldMissingInputTask,
  ttl: days(1),
  pollInterval: minutes(2),
  maxPollInterval: minutes(10),
})
export class AskOpsChannel {
  send(ask: ChannelAsk<typeof HoldMissingInputTask>): Promise<unknown> {
    asked.sent.push(ask);
    return Promise.resolve(asked.sendOutcome?.() ?? ChannelOutcome.awaitReply());
  }

  poll(ask: { readonly refusedCandidateIds?: readonly string[] }): Promise<unknown> {
    asked.polled += 1;
    return Promise.resolve(asked.pollOutcome?.(ask) ?? ChannelOutcome.awaitReply());
  }
}

@Application({
  name: "ask-e2e-application",
  version: "1.0.0",
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [AskE2eWorkflow],
  providers: [AskOpsChannel],
  budgets: TEST_BUDGETS,
  holdPolicy: {
    [HoldReason.RequiredInputMissing]: {
      ask: { channel: AskOpsChannel, assignees: ["desk"], timeout: minutes(30) },
    },
  },
})
export class AskE2eApplication {}
