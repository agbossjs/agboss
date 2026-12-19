import {
  Action,
  ChildPlacement,
  ExecutionContext,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  type Tracked,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { fenceOf } from "../../../src/flow/context/execution-fence.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toWorkflow } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  ItemDto,
  ItemResultDto,
  SummaryAction,
  SummaryWorkflowFinish,
} from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { BookingDto, ConfirmBookingAction } from "./finished-undo.workflow.js";
import { GatedItemAction, YieldLog } from "./remote-child-yield.workflow.js";
import { hours, days } from "../../../src/units/index.js";

/**
 * #484 s07 (CI run 48747700027) — the undo of a failed `AnyWorker` child runs in its parent's pass
 * while a sibling `AnyWorker` child still runs elsewhere: its parent's lease is yielded for that
 * sibling. Each child books its item — undone by a cancel that reads its lease fence, as an undo's
 * fenced write does — then passes the gate of `remote-child-yield.workflow.ts`: a `gate…` item
 * waits there, an item to fail fails at once.
 */

/** Each cancel: its booking and the fence token it read (reset with `resetYieldedUndo`). */
export const yieldedUndoSeen = { cancels: [] as string[] };

export function resetYieldedUndo(): void {
  yieldedUndoSeen.cancels.length = 0;
}

@Action({
  timeout: hours(1),
  name: "fenced-cancel-booking-action",
  description: "Cancels the booking under the lease fence",
  effect: "idempotent",
  input: { booking: BookingDto },
  deps: [ExecutionContext],
})
export class FencedCancelBookingAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: { readonly booking: Tracked<BookingDto> }): Promise<void> {
    const { token } = fenceOf(this.executionContext);
    yieldedUndoSeen.cancels.push(`${input.booking.bookingId}@${String(token)}`);
    return Promise.resolve();
  }
}

@Action({
  timeout: hours(1),
  name: "fenced-book-item-action",
  description: "Books the item",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: BookingDto,
  compensateWith: FencedCancelBookingAction,
})
export class FencedBookItemAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<BookingDto> {
    return Promise.resolve({ bookingId: `booking-${input.item.name}` });
  }
}

@WorkflowStart({
  name: "yielded-undo-child-workflow-start",
  description: "One item to book and check",
  input: ItemDto,
})
export class YieldedUndoChildWorkflowStart {}

@WorkflowFinish({
  name: "yielded-undo-child-workflow-finish",
  description: "The item, booked and checked",
  output: ItemResultDto,
})
export class YieldedUndoChildWorkflowFinish {}

@Workflow({
  placement: ChildPlacement.AnyWorker,
  name: "yielded-undo-child-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(YieldedUndoChildWorkflowStart)
      .toAction(FencedBookItemAction)
      .toAction(GatedItemAction)
      .toAction(ConfirmBookingAction)
      .toFinish(YieldedUndoChildWorkflowFinish),
  ],
})
export class YieldedUndoChildWorkflow {}

@WorkflowStart({
  name: "yielded-undo-workflow-start",
  description: "The items, each booked and checked by a child on any instance",
  input: listOf(ItemDto),
})
export class YieldedUndoWorkflowStart {}

@Workflow({
  name: "yielded-undo-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(YieldedUndoWorkflowStart)
      .forEachItem(toWorkflow(YieldedUndoChildWorkflow), { takeFirst: 2, maxConcurrency: 2 })
      .join()
      .toAction(SummaryAction)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class YieldedUndoWorkflow {}

@Application({
  name: "yielded-undo-application",
  version: "1.0.0",
  workflows: [YieldedUndoWorkflow],
  observers: [YieldLog],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
})
export class YieldedUndoApplication {}
