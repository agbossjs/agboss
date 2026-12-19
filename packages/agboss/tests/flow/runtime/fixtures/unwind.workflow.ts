import { StepError } from "../../../../src/core/error-families/step-errors.js";
import {
  Observer,
  listOf,
  Action,
  ExecutionContext,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type CompensationEndEvent,
  type ExecutionCancelEvent,
  type ExecutionErrorEvent,
  type Tracked,
  Ttl,
} from "../../../../src/index.js";
import { Injectable } from "../../../../src/components/decorators.js";
import { ExecutionCancelledError } from "../../../../src/core/errors.js";
import { Application } from "../../../../src/application/application.js";
import { seconds, days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";
import { onStart, toAction, toWorkflow } from "../../../helpers/flow.js";
import {
  ChargeCardAction,
  ConfirmSeatAction,
  HoldSeatAction,
  NotReservedWorkflowFinish,
  ReleaseRoomAction,
  ReleaseSeatAction,
  ReservedDto,
  ReservedWorkflowFinish,
  ReserveRoomAction,
  ReserveSeatAction,
  RoomDto,
  SeatConfirmedDto,
  SeatConfirmedWorkflowFinish,
  UndoDesk,
  UndoDeskError,
  UndoRequestDto,
  ReservedAction,
} from "./undo.workflow.js";
import { toFinish } from "../../../helpers/flow.js";

/**
 * #340 PR 3 — executions that end without a finish: the reservations of `undo.workflow.ts`, a
 * gate the tests hold a step at (`UnwindGate.wait`, on the step's signal), and a child workflow
 * per guest that reserves a room and waits.
 */

/** Where a test holds a step: `wait` resolves when the test lets it go. */
@Injectable()
export class UnwindGate {
  wait(_guest: string, _signal: AbortSignal): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "wait-action",
  description: "Waits at the gate",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { request: UndoRequestDto },
  deps: [UnwindGate, ExecutionContext],
})
export class WaitAction {
  constructor(
    private readonly unwindGate: UnwindGate,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: { readonly request: Tracked<UndoRequestDto> }): Promise<void> {
    await this.unwindGate.wait(input.request.guest, this.executionContext.signal);
  }
}

@Action({
  timeout: seconds(30),
  name: "seat-and-room-action",
  description: "The confirmed seat and the room",
  effect: "read-only",
  input: { seat: SeatConfirmedDto, room: RoomDto },
  output: ReservedDto,
})
export class SeatAndRoomAction {
  async execute(input: {
    readonly seat: Tracked<SeatConfirmedDto>;
    readonly room: Tracked<RoomDto>;
  }): Promise<ReservedDto> {
    return { summary: `${input.seat.seatId} + ${input.room.roomId}` };
  }
}

@WorkflowFinish({
  name: "seat-and-room-workflow-finish",
  description: "The confirmed seat and the room",
  output: ReservedDto,
})
export class SeatAndRoomWorkflowFinish {}

@WorkflowStart({
  name: "unwind-workflow-start",
  description: "Seat, room, wait",
  input: UndoRequestDto,
})
export class UnwindWorkflowStart {}

/** A seat held until confirmed, a room a finish commits, a wait between them and the commit. */
@Workflow({
  name: "unwind-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UnwindWorkflowStart)
      .toAction(HoldSeatAction)
      .toAction(ReserveRoomAction)
      .toAction(WaitAction)
      .toAction(ConfirmSeatAction)
      .toAction(SeatAndRoomAction)
      .toFinish(SeatAndRoomWorkflowFinish),
  ],
  providers: [UndoDesk, UnwindGate],
})
export class UnwindWorkflow {}

@WorkflowStart({
  name: "unwind-committed-workflow-start",
  description: "Seat confirmed, then a room and a wait",
  input: UndoRequestDto,
})
export class UnwindCommittedWorkflowStart {}

/** The seat is committed before the wait: only the room is undone. */
@Workflow({
  name: "unwind-committed-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UnwindCommittedWorkflowStart)
      .toAction(HoldSeatAction)
      .toAction(ConfirmSeatAction)
      .toAction(ReserveRoomAction)
      .toAction(WaitAction)
      .toAction(SeatAndRoomAction)
      .toFinish(SeatAndRoomWorkflowFinish),
  ],
  providers: [UndoDesk, UnwindGate],
})
export class UnwindCommittedWorkflow {}

@WorkflowStart({
  name: "unwind-side-path-workflow-start",
  description: "A failed charge undone on its side path, then a wait",
  input: UndoRequestDto,
})
export class UnwindSidePathWorkflowStart {}

/** The side path undoes both, then waits: a cancel there undoes nothing again. */
@Workflow({
  name: "unwind-side-path-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UnwindSidePathWorkflowStart)
      .toAction(HoldSeatAction)
      .toAction(ReserveRoomAction)
      .toAction(ChargeCardAction)
      .onError(
        UndoDeskError,
        toAction(ReleaseRoomAction)
          .toAction(ReleaseSeatAction)
          .toAction(WaitAction)
          .toFinish(NotReservedWorkflowFinish),
      )
      .toAction(ConfirmSeatAction)
      .toFinish(SeatConfirmedWorkflowFinish),
  ],
  providers: [UndoDesk, UnwindGate],
})
export class UnwindSidePathWorkflow {}

@WorkflowStart({
  name: "unwind-room-workflow-start",
  description: "One guest",
  input: UndoRequestDto,
})
export class UnwindRoomWorkflowStart {}

@WorkflowFinish({ name: "room-reserved-workflow-finish", description: "The room", output: RoomDto })
export class RoomReservedWorkflowFinish {}

/** The child: one guest's room, then a wait. */
@Workflow({
  name: "unwind-room-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UnwindRoomWorkflowStart)
      .toAction(ReserveRoomAction)
      .toAction(WaitAction)
      .toFinish(RoomReservedWorkflowFinish),
  ],
  providers: [UndoDesk, UnwindGate],
})
export class UnwindRoomWorkflow {}

@WorkflowStart({
  name: "unwind-many-workflow-start",
  description: "A room per guest",
  input: listOf(UndoRequestDto),
})
export class UnwindManyWorkflowStart {}

@Action({
  timeout: seconds(30),
  name: "rooms-reserved-action",
  description: "Every room",
  effect: "read-only",
  input: { rooms: listOf(RoomDto) },
  output: ReservedDto,
})
export class RoomsReservedAction {
  async execute(input: { readonly rooms: readonly Tracked<RoomDto>[] }): Promise<ReservedDto> {
    return {
      summary: input.rooms.map((room) => room.roomId)
        .join(", "),
    };
  }
}

@WorkflowFinish({
  name: "rooms-reserved-workflow-finish",
  description: "Every room",
  output: ReservedDto,
})
export class RoomsReservedWorkflowFinish {}

/** A child per guest: a failing one aborts the others (`FailFast`), each undoes its own room. */
@Workflow({
  name: "unwind-many-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UnwindManyWorkflowStart)
      .forEachItem(toWorkflow(UnwindRoomWorkflow), { takeFirst: 5, maxConcurrency: 2 })
      .join()
      .toAction(RoomsReservedAction)
      .toFinish(RoomsReservedWorkflowFinish),
  ],
})
export class UnwindManyWorkflow {}

@WorkflowStart({
  name: "unwind-parent-workflow-start",
  description: "A seat, then the child's room",
  input: UndoRequestDto,
})
export class UnwindParentWorkflowStart {}

/** A seat, then one child: its failure is the side path's, a failed undo of it nobody's (S5). */
@Workflow({
  name: "unwind-parent-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UnwindParentWorkflowStart)
      .toAction(ReserveSeatAction)
      .toWorkflow(UnwindRoomWorkflow)
      .onError(StepError, toAction(ReleaseSeatAction)
        .toFinish(NotReservedWorkflowFinish))
      .toAction(ReservedAction)
      .toFinish(ReservedWorkflowFinish),
  ],
  providers: [UndoDesk],
})
export class UnwindParentWorkflow {}

/** What the tests read: every undo that ended, every execution that failed. */
export const unwindSeen: {
  readonly undos: CompensationEndEvent[];
  readonly errors: ExecutionErrorEvent[];
} = { undos: [], errors: [] };

@Observer()
export class UnwindLog {
  onCompensationEnd(event: CompensationEndEvent): void {
    unwindSeen.undos.push(event);
  }

  onExecutionError(event: ExecutionErrorEvent): void {
    unwindSeen.errors.push(event);
  }

  /** A cancel (#1341) is the root's end as an error was: kept error-shaped, with the cancel as its error. */
  onExecutionCancel(event: ExecutionCancelEvent): void {
    unwindSeen.errors.push({
      ...event,
      error: new ExecutionCancelledError({ message: `thread "${event.threadId}" was cancelled` }),
    });
  }
}

@Application({
  name: "unwind-application",
  version: "1.0.0",
  workflows: [
    UnwindWorkflow,
    UnwindCommittedWorkflow,
    UnwindSidePathWorkflow,
    UnwindManyWorkflow,
    UnwindParentWorkflow,
  ],
  observers: [UnwindLog],
  budgets: TEST_BUDGETS,
  executionLimits: { compensationTimeout: seconds(5) },
})
export class UnwindApplication {}
