import {
  Action,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
  Ttl,
} from "../../../src/index.js";
import { hours, seconds, days } from "../../../src/units/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { BookingDto } from "./finished-undo.workflow.js";

/**
 * #825 — an undo that writes under a business key: a fenced effect and an outbound call, each with
 * its fingerprint, run by an automatic undo — a root's (the execution failed) and a child's (its own
 * failure, in its parent's node). The undo's frame carries the application's idempotency keys, as a
 * step's does: a business key's fingerprint is made there, never refused for want of a key.
 */

/** What the undo did: each refund booked and each refund sent, by booking. */
export const keyedUndoSeen = { booked: [] as string[], sent: [] as string[] };

@Action({
  timeout: hours(1),
  name: "keyed-refund-action",
  description: "Refunds the booking under its business key: booked once, sent once",
  effect: "idempotent",
  input: { booking: BookingDto },
  deps: [Idempotency],
})
export class KeyedRefundAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly booking: Tracked<BookingDto> }): Promise<void> {
    const { bookingId } = input.booking;
    const businessKey = `refund:${bookingId}`;
    await this.idempotency.runOnce({
      name: "book-refund",
      key: businessKey,
      fingerprint: { bookingId },
      ttl: hours(24),
      execute: () => {
        keyedUndoSeen.booked.push(bookingId);
        return { bookingId };
      },
    });
    await this.idempotency.sendOnce({
      name: "refund",
      key: businessKey,
      target: "payments",
      operation: "refund",
      request: { bookingId },
      timeout: seconds(15),
      ttl: hours(48),
      send: () => {
        keyedUndoSeen.sent.push(bookingId);
        return { refundId: `refund-${bookingId}` };
      },
      recovery: OutboundRecovery.permanentLookup<never>(() => Reconciliation.notExecuted()),
    });
  }
}

@Action({
  timeout: hours(1),
  name: "keyed-booking-action",
  description: "Books the item; its undo refunds it under the booking's business key",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: BookingDto,
  compensateWith: KeyedRefundAction,
})
export class KeyedBookingAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<BookingDto> {
    return Promise.resolve({ bookingId: `booking-${input.item.name}` });
  }
}

@Action({
  timeout: hours(1),
  name: "refusing-carrier-action",
  description: "The carrier refuses: the execution fails, its booking is undone",
  effect: "read-only",
  input: { item: ItemDto, booking: BookingDto },
  output: ItemResultDto,
})
export class RefusingCarrierAction {
  execute(): Promise<ItemResultDto> {
    return Promise.reject(new Error("the carrier refused"));
  }
}

@WorkflowStart({ name: "keyed-undo-workflow-start", description: "One item", input: ItemDto })
export class KeyedUndoWorkflowStart {}
@WorkflowFinish({ name: "keyed-undo-workflow-finish", description: "Done", output: ItemResultDto })
export class KeyedUndoWorkflowFinish {}

@Workflow({
  name: "keyed-undo-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(KeyedUndoWorkflowStart)
      .toAction(KeyedBookingAction)
      .toAction(RefusingCarrierAction)
      .toFinish(KeyedUndoWorkflowFinish),
  ],
})
export class KeyedUndoWorkflow {}

@WorkflowStart({ name: "keyed-parent-workflow-start", description: "One item", input: ItemDto })
export class KeyedParentWorkflowStart {}
@WorkflowFinish({
  name: "keyed-parent-workflow-finish",
  description: "Done",
  output: ItemResultDto,
})
export class KeyedParentWorkflowFinish {}

@Workflow({
  name: "keyed-parent-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(KeyedParentWorkflowStart)
      .toWorkflow(KeyedUndoWorkflow)
      .toFinish(KeyedParentWorkflowFinish),
  ],
})
export class KeyedParentWorkflow {}

@Application({
  name: "keyed-undo-application",
  version: "1.0.0",
  workflows: [KeyedUndoWorkflow, KeyedParentWorkflow],
  budgets: TEST_BUDGETS,
})
export class KeyedUndoApplication {}
