import { Text } from "../../../../src/dto/index.js";
import {
  Observer,
  Action,
  ExecutionContext,
  SpendRecorder,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type CompensationEndEvent,
  type CompensationStartEvent,
  type Tracked,
  Ttl,
} from "../../../../src/index.js";
import { Injectable } from "../../../../src/components/decorators.js";
import { Application } from "../../../../src/application/application.js";
import { seconds, usd, days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";
import { onStart, toAction, toFinish } from "../../../helpers/flow.js";
import { FencedEffectRepository } from "../../../../src/infrastructure/fenced-effect.repository.js";

/**
 * #340 PR 2 — undoable reservations: a seat (undone by its release, committed by its
 * confirmation), a room (undone by its release, committed by a finish) and a card charge (no
 * undo) that may fail. The desk is the I/O the tests mock; each undo passes its key and its
 * clean-up signal to it, and records what its `ExecutionContext` said.
 */

export class UndoRequestDto {
  @Text({ prompt: "who reserves" })
  guest!: string;
}

export class SeatDto {
  @Text({ prompt: "the seat's id" })
  seatId!: string;
}

export class RoomDto {
  @Text({ prompt: "the room's id" })
  roomId!: string;
}

export class SeatConfirmedDto {
  @Text({ prompt: "the confirmed seat" })
  seatId!: string;
}

export class ReservedDto {
  @Text({ prompt: "what was reserved" })
  summary!: string;
}

/** The desk refused, or did not answer. */
export class UndoDeskError extends Error {
  override name = "UndoDeskError";
}

/** What an undo's step said while it ran. */
export interface UndoStepSeen {
  readonly key: string;
  readonly compensates: string | undefined;
  readonly isAborted: boolean;
}

/** The reservation desk: every call the tests mock. */
@Injectable()
export class UndoDesk {
  reserve(kind: string): Promise<string> {
    return Promise.resolve(`${kind}-1`);
  }

  release(_id: string, _key: string, _signal: AbortSignal): Promise<void> {
    return Promise.resolve();
  }

  charge(): Promise<void> {
    return Promise.resolve();
  }

  seen(_step: UndoStepSeen): void {
    // the tests read what each undo's step said
  }
}

/** An undo's body: what its step says, then the release on its clean-up signal. */
async function released(
  desk: UndoDesk,
  executionContext: ExecutionContext,
  id: string,
): Promise<void> {
  const { step, signal } = executionContext;
  desk.seen({
    key: step.idempotencyKey,
    compensates: step.compensates?.idempotencyKey,
    isAborted: signal.aborted,
  });
  await desk.release(id, step.idempotencyKey, signal);
}

@Action({
  timeout: seconds(30),
  name: "release-seat-action",
  description: "Releases the seat",
  effect: "idempotent",
  input: { seat: SeatDto },
  deps: [UndoDesk, ExecutionContext, SpendRecorder, FencedEffectRepository],
})
export class ReleaseSeatAction {
  constructor(
    private readonly undoDesk: UndoDesk,
    private readonly executionContext: ExecutionContext,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  async execute(input: { readonly seat: Tracked<SeatDto> }): Promise<void> {
    this.spendRecorder.record({ service: "seat-desk", cost: usd(0.001) });
    await released(this.undoDesk, this.executionContext, input.seat.seatId);
  }
}

@Action({
  timeout: seconds(30),
  name: "release-room-action",
  description: "Releases the room",
  effect: "idempotent",
  input: { room: RoomDto },
  deps: [UndoDesk, ExecutionContext, FencedEffectRepository],
})
export class ReleaseRoomAction {
  constructor(
    private readonly undoDesk: UndoDesk,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: { readonly room: Tracked<RoomDto> }): Promise<void> {
    await released(this.undoDesk, this.executionContext, input.room.roomId);
  }
}

@Action({
  timeout: seconds(30),
  name: "confirm-seat-action",
  description: "Confirms the seat",
  effect: "read-only",
  input: { seat: SeatDto },
  output: SeatConfirmedDto,
})
export class ConfirmSeatAction {
  execute(input: { readonly seat: Tracked<SeatDto> }): Promise<SeatConfirmedDto> {
    return Promise.resolve({ seatId: input.seat.seatId });
  }
}

@Action({
  timeout: seconds(30),
  name: "reserve-seat-action",
  description: "Reserves a seat; a finish commits it",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { request: UndoRequestDto },
  output: SeatDto,
  compensateWith: ReleaseSeatAction,
  deps: [UndoDesk],
})
export class ReserveSeatAction {
  constructor(private readonly undoDesk: UndoDesk) {}

  async execute(): Promise<SeatDto> {
    return { seatId: await this.undoDesk.reserve("seat") };
  }
}

@Action({
  timeout: seconds(30),
  name: "hold-seat-action",
  description: "Holds a seat until it is confirmed",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { request: UndoRequestDto },
  output: SeatDto,
  compensateWith: ReleaseSeatAction,
  committedBy: ConfirmSeatAction,
  deps: [UndoDesk],
})
export class HoldSeatAction {
  constructor(private readonly undoDesk: UndoDesk) {}

  async execute(): Promise<SeatDto> {
    return { seatId: await this.undoDesk.reserve("seat") };
  }
}

@Action({
  timeout: seconds(30),
  name: "notify-desk-action",
  description: "Tells a person what could not be undone",
  effect: "read-only",
  input: { request: UndoRequestDto },
})
export class NotifyDeskAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "reserve-room-action",
  description: "Reserves a room",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { request: UndoRequestDto },
  output: RoomDto,
  compensateWith: ReleaseRoomAction,
  deps: [UndoDesk],
})
export class ReserveRoomAction {
  constructor(private readonly undoDesk: UndoDesk) {}

  async execute(): Promise<RoomDto> {
    return { roomId: await this.undoDesk.reserve("room") };
  }
}

@Action({
  timeout: seconds(30),
  name: "charge-card-action",
  description: "Charges the card",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { request: UndoRequestDto },
  deps: [UndoDesk],
})
export class ChargeCardAction {
  constructor(private readonly undoDesk: UndoDesk) {}

  async execute(): Promise<void> {
    await this.undoDesk.charge();
  }
}

@WorkflowStart({ name: "undo-workflow-start", description: "A reservation", input: UndoRequestDto })
export class UndoWorkflowStart {}

@WorkflowStart({
  name: "undo-unhandled-workflow-start",
  description: "A reservation, no side path",
  input: UndoRequestDto,
})
export class UndoUnhandledWorkflowStart {}

@WorkflowStart({
  name: "undo-path-workflow-start",
  description: "One by one",
  input: UndoRequestDto,
})
export class UndoPathWorkflowStart {}

@Action({
  timeout: seconds(30),
  name: "reserved-action",
  description: "Reserved",
  effect: "read-only",
  input: { seat: SeatDto, room: RoomDto },
  output: ReservedDto,
})
export class ReservedAction {
  async execute(input: {
    readonly seat: Tracked<SeatDto>;
    readonly room: Tracked<RoomDto>;
  }): Promise<ReservedDto> {
    return { summary: `${input.seat.seatId} + ${input.room.roomId}` };
  }
}

@WorkflowFinish({
  name: "reserved-workflow-finish",
  description: "Reserved",
  output: ReservedDto,
})
export class ReservedWorkflowFinish {}

@WorkflowFinish({
  name: "not-reserved-workflow-finish",
  description: "Nothing reserved",
  output: UndoRequestDto,
})
export class NotReservedWorkflowFinish {}

@WorkflowFinish({
  name: "seat-confirmed-workflow-finish",
  description: "The seat, confirmed",
  output: SeatConfirmedDto,
})
export class SeatConfirmedWorkflowFinish {}

/** A failed join with a side path: the finished reservations are undone before it runs. */
@Workflow({
  name: "undo-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UndoWorkflowStart)
      .inParallel([
        toAction(ReserveSeatAction),
        toAction(ReserveRoomAction),
        toAction(ChargeCardAction),
      ])
      .join()
      .onError(UndoDeskError, toFinish(NotReservedWorkflowFinish))
      .toAction(ReservedAction)
      .toFinish(ReservedWorkflowFinish),
  ],
  providers: [UndoDesk],
})
export class UndoWorkflow {}

/** A failed join without a side path: undone, then the execution fails with the branch's error. */
@Workflow({
  name: "undo-unhandled-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UndoUnhandledWorkflowStart)
      .inParallel([
        toAction(ReserveSeatAction),
        toAction(ReserveRoomAction),
        toAction(ChargeCardAction),
      ])
      .join()
      .toAction(ReservedAction)
      .toFinish(ReservedWorkflowFinish),
  ],
  providers: [UndoDesk],
})
export class UndoUnhandledWorkflow {}

/**
 * One by one: the side path of a failed charge undoes the room, then the seat — the seat's own
 * failure handed to a person; otherwise the confirmation commits the seat, the finish the room.
 */
@Workflow({
  name: "undo-path-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(UndoPathWorkflowStart)
      .toAction(HoldSeatAction)
      .toAction(ReserveRoomAction)
      .toAction(ChargeCardAction)
      .onError(
        UndoDeskError,
        toAction(ReleaseRoomAction)
          .toAction(ReleaseSeatAction)
          .onError(UndoDeskError, toAction(NotifyDeskAction)
            .toFinish(NotReservedWorkflowFinish))
          .toFinish(NotReservedWorkflowFinish),
      )
      .toAction(ConfirmSeatAction)
      .toFinish(SeatConfirmedWorkflowFinish),
  ],
  providers: [UndoDesk],
})
export class UndoPathWorkflow {}

/** Every compensation event, in order. */
export const undoEvents: (CompensationStartEvent | CompensationEndEvent)[] = [];

@Observer()
export class UndoLog {
  onCompensationStart(event: CompensationStartEvent): void {
    undoEvents.push(event);
  }

  onCompensationEnd(event: CompensationEndEvent): void {
    undoEvents.push(event);
  }
}

@Application({
  name: "undo-application",
  version: "1.0.0",
  workflows: [UndoWorkflow, UndoUnhandledWorkflow, UndoPathWorkflow],
  observers: [UndoLog],
  budgets: TEST_BUDGETS,
})
export class UndoApplication {}

/** The same workflows with a short undo bound (`compensationTimeout`). */
@Application({
  name: "undo-quick-application",
  version: "1.0.0",
  workflows: [UndoWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { compensationTimeout: seconds(2) },
})
export class UndoQuickApplication {}
