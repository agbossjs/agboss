import { beforeEach, describe, expect } from "vitest";
import { Application } from "../../../src/application/application.js";
import { Text } from "../../../src/dto/index.js";
import {
  Action,
  CompensationStatus,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
} from "../../../src/index.js";
import { testWith } from "../../../src/testing/index.js";
import { days, seconds } from "../../../src/units/index.js";
import { execute, onStart, toAction, toFinish } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "../fixtures/budgets.js";

/**
 * #1757: an undoable action that is a branch of a launch and gives a list. Its undo reads that list — whole, or the items
 * of one class — though the join, which failed, never wrote it into the scope.
 */
class TripDto {
  @Text({ prompt: "who travels" })
  guest!: string;
}
class SeatDto {
  @Text({ prompt: "the seat" })
  seatId!: string;
}
class RoomDto {
  @Text({ prompt: "the room" })
  roomId!: string;
}
class CardError extends Error {
  override name = "CardError";
}

const undone: unknown[] = [];
const REPEATABLE = "a test double: a repeat of its step is harmless";

@Action({
  name: "release-all-action",
  description: "Releases what was reserved",
  effect: "idempotent",
  timeout: seconds(30),
  input: { all: listOf(SeatDto, RoomDto), rooms: listOf(RoomDto) },
})
class ReleaseAllAction {
  execute(input: { readonly all: readonly object[]; readonly rooms: readonly object[] }) {
    undone.push(
      input.all.map((one) => one.constructor.name),
      JSON.stringify(input),
    );
    return Promise.resolve();
  }
}

@Action({
  name: "reserve-all-action",
  description: "Reserves a seat and a room",
  effect: "at-least-once",
  reason: REPEATABLE,
  timeout: seconds(30),
  input: { trip: TripDto },
  output: listOf(SeatDto, RoomDto),
  compensateWith: ReleaseAllAction,
})
class ReserveAllAction {
  execute(): Promise<(SeatDto | RoomDto)[]> {
    const seat = Object.assign(new SeatDto(), { seatId: "s-1" });
    const room = Object.assign(new RoomDto(), { roomId: "r-1" });
    return Promise.resolve([seat, room]);
  }
}

@Action({
  name: "charge-trip-action",
  description: "Charges the card, which is refused",
  effect: "at-least-once",
  reason: REPEATABLE,
  timeout: seconds(30),
  input: { trip: TripDto },
})
class ChargeTripAction {
  execute(): Promise<void> {
    return Promise.reject(new CardError("declined"));
  }
}

@Action({
  name: "confirm-trip-action",
  description: "Confirms what was reserved",
  effect: "read-only",
  timeout: seconds(30),
  input: { all: listOf(SeatDto, RoomDto) },
})
class ConfirmTripAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@WorkflowStart({ name: "trip-workflow-start", description: "A trip", input: TripDto })
class TripStart {}
@WorkflowFinish({ name: "no-trip-workflow-finish", description: "No trip", output: TripDto })
class NoTripFinish {}
@WorkflowFinish({ name: "trip-workflow-finish", description: "Reserved", output: TripDto })
class TripFinish {}

@Workflow({
  name: "trip-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TripStart)
      .inParallel([toAction(ReserveAllAction), toAction(ChargeTripAction)])
      .join()
      .onError(CardError, toFinish(NoTripFinish))
      .toAction(ConfirmTripAction)
      .toFinish(TripFinish),
  ],
})
class TripWorkflow {}

@Application({
  name: "trip-application",
  version: "1.0.0",
  workflows: [TripWorkflow],
  budgets: TEST_BUDGETS,
})
class TripApplication {}

const test = testWith(TripApplication);

beforeEach(() => {
  undone.length = 0;
});

describe("#1757: the undo of a branch that gave a list", () => {
  test("reads the whole list and the items of one class, and is not held", async ({ app }) => {
    const result = await execute(app, TripStart, { guest: "ada" });

    expect(result).toFinishWith(NoTripFinish, { guest: "ada" });
    expect(undone).toEqual([
      ["SeatDto", "RoomDto"],
      JSON.stringify({ all: [{ seatId: "s-1" }, { roomId: "r-1" }], rooms: [{ roomId: "r-1" }] }),
    ]);
    expect(result.compensations.map((one) => one.status)).toEqual([CompensationStatus.Compensated]);
  });
});
