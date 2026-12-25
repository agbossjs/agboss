/**
 * #1341: a parent workflow keeps its own deposit while a child's partial undo (inParallel join,
 * forEachItem join, or a queued AnyWorker child) begins and is interrupted before it finishes.
 */
import type { Class } from "../../../src/components/injection.js";
import { Text } from "../../../src/dto/index.js";
import {
  Action,
  Application,
  ChildPlacement,
  StepError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
} from "../../../src/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toFinish } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

export class DoorNoteDto {
  @Text({ prompt: "a note" }) note!: string;
}

export class DoorItemDto {
  @Text({ prompt: "an item name" }) label!: string;
}

export const door = {
  ran: [] as string[],
  onRefund: undefined as (() => Promise<void>) | undefined,
};

export function resetDoor(): void {
  door.ran.length = 0;
  door.onRefund = undefined;
}

const base = {
  effect: "at-least-once",
  reason: "a test double",
  timeout: seconds(30),
  input: { note: DoorNoteDto },
} as const;

@Action({
  timeout: seconds(30),
  effect: "idempotent",
  input: { note: DoorNoteDto },
  name: "door-return-deposit-action",
  description: "Returns the parent deposit",
})
class ReturnDepositAction {
  execute(): void {
    door.ran.push("deposit returned");
  }
}

@Action({
  ...base,
  name: "door-deposit-action",
  description: "Takes the parent deposit outside the child partial undo",
  compensateWith: ReturnDepositAction,
})
class DepositAction {
  execute(): void {
    door.ran.push("deposit");
  }
}

@Action({
  timeout: seconds(30),
  effect: "idempotent",
  input: { note: DoorNoteDto },
  name: "door-refund-action",
  description: "Refunds the child booking",
})
class RefundAction {
  async execute(): Promise<void> {
    door.ran.push("refund-start");
    await door.onRefund?.();
    door.ran.push("refunded");
  }
}

@Action({
  ...base,
  name: "door-book-action",
  description: "Books inside the child join",
  compensateWith: RefundAction,
})
class BookAction {
  execute(): void {
    door.ran.push("booked");
  }
}

@Action({
  ...base,
  name: "door-fail-action",
  description: "Fails the join",
})
class FailAction {
  execute(): Promise<void> {
    return Promise.reject(new Error("boom"));
  }
}

@Action({
  ...base,
  name: "door-next-action",
  description: "Runs after the child returns",
})
class NextAction {
  execute(): void {
    door.ran.push("next");
  }
}

@Action({
  ...base,
  name: "door-items-action",
  description: "Produces two items for forEachItem",
  output: listOf(DoorItemDto),
})
class ItemsAction {
  execute(): DoorItemDto[] {
    return [{ label: "ok" }, { label: "fail" }];
  }
}

@Action({
  timeout: seconds(30),
  effect: "idempotent",
  input: { item: DoorItemDto },
  name: "door-item-refund-action",
  description: "Refunds one item",
})
class ItemRefundAction {
  async execute(): Promise<void> {
    door.ran.push("item-refund-start");
    await door.onRefund?.();
    door.ran.push("item-refunded");
  }
}

@Action({
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double",
  input: { item: DoorItemDto },
  name: "door-item-action",
  description: "Books ok or fails on fail",
  compensateWith: ItemRefundAction,
})
class ItemAction {
  execute({ item }: { readonly item: DoorItemDto }): Promise<void> {
    if (item.label === "fail") return Promise.reject(new Error("item boom"));
    door.ran.push("item-booked");
    return Promise.resolve();
  }
}

const startOf = (name: string): Class => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: name, input: DoorNoteDto })
  class Start {}
  return Start;
};
const finishOf = (name: string): Class => {
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: name, output: DoorNoteDto })
  class Finish {}
  return Finish;
};
const common = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

const ChildJoinStart = startOf("door-child-join");
const ChildJoinFinish = finishOf("door-child-join");
@Workflow({
  ...common,
  name: "door-child-join-workflow",
  flow: [
    onStart(ChildJoinStart)
      .inParallel([toAction(BookAction), toAction(FailAction)])
      .join()
      .onError(StepError, toFinish(ChildJoinFinish))
      .toAction(NextAction)
      .toFinish(ChildJoinFinish),
  ],
})
class ChildJoinWorkflow {}

const ChildQueuedStart = startOf("door-child-queued");
const ChildQueuedFinish = finishOf("door-child-queued");
@Workflow({
  ...common,
  name: "door-child-queued-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(ChildQueuedStart)
      .inParallel([toAction(BookAction), toAction(FailAction)])
      .join()
      .onError(StepError, toFinish(ChildQueuedFinish))
      .toAction(NextAction)
      .toFinish(ChildQueuedFinish),
  ],
})
class ChildQueuedWorkflow {}

const ChildForEachStart = startOf("door-child-foreach");
const ChildForEachFinish = finishOf("door-child-foreach");
@Workflow({
  ...common,
  name: "door-child-foreach-workflow",
  flow: [
    onStart(ChildForEachStart)
      .toAction(ItemsAction)
      .forEachItem(toAction(ItemAction), { takeFirst: 4 })
      .join()
      .onError(StepError, toFinish(ChildForEachFinish))
      .toAction(NextAction)
      .toFinish(ChildForEachFinish),
  ],
})
class ChildForEachWorkflow {}

export const JoinDoorStart = startOf("door-join");
@Workflow({
  ...common,
  name: "door-join-workflow",
  flow: [
    onStart(JoinDoorStart)
      .toAction(DepositAction)
      .toWorkflow(ChildJoinWorkflow)
      .toAction(NextAction)
      .toFinish(finishOf("door-join")),
  ],
})
class JoinDoorWorkflow {}

export const QueuedDoorStart = startOf("door-queued");
@Workflow({
  ...common,
  name: "door-queued-workflow",
  flow: [
    onStart(QueuedDoorStart)
      .toAction(DepositAction)
      .toWorkflow(ChildQueuedWorkflow)
      .toAction(NextAction)
      .toFinish(finishOf("door-queued")),
  ],
})
class QueuedDoorWorkflow {}

export const ForEachDoorStart = startOf("door-foreach");
@Workflow({
  ...common,
  name: "door-foreach-workflow",
  flow: [
    onStart(ForEachDoorStart)
      .toAction(DepositAction)
      .toWorkflow(ChildForEachWorkflow)
      .toAction(NextAction)
      .toFinish(finishOf("door-foreach")),
  ],
})
class ForEachDoorWorkflow {}

const application = {
  version: "1.0.0",
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
  workflows: [
    ChildJoinWorkflow,
    ChildQueuedWorkflow,
    ChildForEachWorkflow,
    JoinDoorWorkflow,
    QueuedDoorWorkflow,
    ForEachDoorWorkflow,
  ],
} as const;

@Application({ ...application, name: "partial-undo-doors-memory-application" })
export class PartialUndoDoorsMemoryApplication {}

@Application({
  ...application,
  name: "partial-undo-doors-sqlite-application",
  storage: sqliteTestStorage({}),
})
export class PartialUndoDoorsSqliteApplication {}
