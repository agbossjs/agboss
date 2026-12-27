import { describe, expect, it } from "vitest";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { Text } from "../../../src/dto/index.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Action } from "../../../src/flow/decorators/action.js";
import type { InputFields } from "../../../src/flow/decorators/declaration.js";
import { DecidedBy, Router } from "../../../src/flow/decorators/router.js";
import { Workflow, type WorkflowOptions } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { historyOf, listOf, optional, type OutputShape } from "../../../src/flow/dto-wrappers.js";
import { Ttl } from "../../../src/index.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { days, seconds } from "../../../src/units/index.js";
import { onStart, skip, toAction, toFinish, toRouter } from "../fixtures/paths.js";

/**
 * #1927: `[action.invalid-compensator-input]` checks launch branches (only launch scope + own
 * return, never siblings or the join) and treats `SlotStatus.Maybe` after a failed join as
 * missing for both ordinary steps and branches.
 */

class TripDto {
  @Text({ prompt: "trip" })
  trip!: string;
}
class SeatDto {
  @Text({ prompt: "seat" })
  seatId!: string;
}
class RoomDto {
  @Text({ prompt: "room" })
  roomId!: string;
}
class VoucherDto {
  @Text({ prompt: "voucher" })
  code!: string;
}
class BookingError extends Error {
  override name = "BookingError";
}

class Noop {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

const UNDO = {
  timeout: seconds(30),
  description: "u",
  effect: "idempotent",
  deps: [FencedEffectRepository],
} as const;
const DO = {
  timeout: seconds(30),
  description: "d",
  effect: "at-least-once",
  reason: "test double",
} as const;

const undoAction = (name: string, input: InputFields) => {
  @Action({ ...UNDO, name, input })
  class Undo extends Noop {}
  return Undo;
};
const branchAction = (
  name: string,
  spec: { input: InputFields; output?: OutputShape; undo: typeof Noop },
) => {
  const options = {
    ...DO,
    name,
    input: spec.input,
    ...(spec.output === undefined ? {} : { output: spec.output }),
    compensateWith: spec.undo,
  };
  @Action(options)
  class Branch extends Noop {}
  return Branch;
};
const plainAction = (name: string, input: InputFields, output?: OutputShape) => {
  const options = { ...DO, name, input, ...(output === undefined ? {} : { output }) };
  @Action(options)
  class Step extends Noop {}
  return Step;
};

@WorkflowStart({ name: "trip-start-workflow-start", description: "s", input: TripDto })
class TripStart {}
@WorkflowStart({
  name: "opt-seat-workflow-start",
  description: "s",
  input: { trip: TripDto, seat: optional(SeatDto) },
})
class OptSeatStart {}
@WorkflowStart({
  name: "seats-workflow-start",
  description: "s",
  input: { seats: listOf(SeatDto) },
})
class SeatsStart {}
@WorkflowFinish({ name: "trip-done-workflow-finish", description: "f", output: TripDto })
class TripDone {}
@WorkflowFinish({ name: "trip-failed-workflow-finish", description: "f", output: TripDto })
class TripFailed {}
@WorkflowFinish({ name: "seats-done-workflow-finish", description: "f", output: listOf(SeatDto) })
class SeatsDone {}

const SiblingRoom = plainAction("sibling-room-action", { trip: TripDto }, RoomDto);
const AfterJoin = plainAction("after-join-action", { trip: TripDto }, VoucherDto);
const OuterSeat = plainAction("outer-seat-action", { trip: TripDto }, SeatDto);
const MidStep = plainAction("mid-step-action", { seat: optional(SeatDto) });
const BookSeat = branchAction("book-seat-action", {
  input: { trip: TripDto },
  output: SeatDto,
  undo: undoAction("undo-seat-action", { trip: TripDto, seat: SeatDto }),
});
const RepeatReadsList = branchAction("repeat-list-action", {
  input: { trip: TripDto },
  output: SeatDto,
  undo: undoAction("undo-repeat-list-action", { seats: listOf(SeatDto) }),
});
const BookNoOut = branchAction("book-no-out-action", {
  input: { trip: TripDto },
  undo: undoAction("undo-no-out-action", { trip: TripDto }),
});
const BadNoOut = branchAction("bad-no-out-action", {
  input: { trip: TripDto },
  undo: undoAction("undo-bad-no-out-action", { room: RoomDto }),
});
const ReadsSibling = branchAction("reads-sibling-action", {
  input: { trip: TripDto },
  output: SeatDto,
  undo: undoAction("undo-sibling-action", { room: RoomDto }),
});
const ReadsJoin = branchAction("reads-join-action", {
  input: { trip: TripDto },
  output: SeatDto,
  undo: undoAction("undo-join-action", { voucher: VoucherDto }),
});
const ListOk = branchAction("list-ok-action", {
  input: { trip: TripDto },
  output: listOf(SeatDto),
  undo: undoAction("undo-list-ok-action", { seats: listOf(SeatDto) }),
});
const ListSingle = branchAction("list-single-action", {
  input: { trip: TripDto },
  output: listOf(SeatDto),
  undo: undoAction("undo-list-single-action", { seat: SeatDto }),
});
const PolyOk = branchAction("poly-ok-action", {
  input: { trip: TripDto },
  output: listOf(SeatDto, RoomDto),
  undo: undoAction("undo-poly-ok-action", {
    all: listOf(SeatDto, RoomDto),
    rooms: listOf(RoomDto),
  }),
});
const PolyBad = branchAction("poly-bad-action", {
  input: { trip: TripDto },
  output: listOf(SeatDto, RoomDto),
  undo: undoAction("undo-poly-bad-action", { v: listOf(VoucherDto) }),
});
const OptStartBad = branchAction("opt-start-bad-action", {
  input: { trip: TripDto },
  output: RoomDto,
  undo: undoAction("undo-opt-start-bad-action", { seat: SeatDto }),
});
const OptStartOk = branchAction("opt-start-ok-action", {
  input: { trip: TripDto },
  output: RoomDto,
  undo: undoAction("undo-opt-start-ok-action", { seat: optional(SeatDto), room: RoomDto }),
});
const OptUndoOk = branchAction("opt-undo-ok-action", {
  input: { trip: TripDto },
  output: SeatDto,
  undo: undoAction("undo-opt-undo-ok-action", { seat: SeatDto, room: optional(RoomDto) }),
});
const ItemOk = branchAction("item-ok-action", {
  input: { seat: SeatDto },
  output: RoomDto,
  undo: undoAction("undo-item-ok-action", { seat: SeatDto, seats: listOf(SeatDto), room: RoomDto }),
});
const ItemBad = branchAction("item-bad-action", {
  input: { seat: SeatDto },
  output: RoomDto,
  undo: undoAction("undo-item-bad-action", { voucher: VoucherDto }),
});
const UndoMaybeSeat = undoAction("undo-maybe-seat-action", { seat: SeatDto });
const UndoMaybeHistorySeat = undoAction("undo-maybe-history-seat-action", {
  seat: historyOf(SeatDto),
});
const UndoOptSeat = undoAction("undo-opt-seat-action", { seat: optional(SeatDto) });
const OrdinaryMaybeBad = branchAction("ordinary-maybe-bad-action", {
  input: { seat: optional(SeatDto) },
  undo: UndoMaybeSeat,
});
const OrdinaryMaybeHistoryBad = branchAction("ordinary-maybe-history-bad-action", {
  input: { seat: optional(SeatDto) },
  undo: UndoMaybeHistorySeat,
});
const OrdinaryMaybeOk = branchAction("ordinary-maybe-ok-action", {
  input: { seat: optional(SeatDto) },
  undo: UndoOptSeat,
});
const BranchMaybeBad = branchAction("branch-maybe-bad-action", {
  input: { seat: optional(SeatDto) },
  undo: UndoMaybeSeat,
});
const BranchMaybeOk = branchAction("branch-maybe-ok-action", {
  input: { seat: optional(SeatDto) },
  undo: UndoOptSeat,
});

@Router({
  name: "pick-branch-router",
  description: "r",
  decidedBy: DecidedBy.Code,
  input: { trip: TripDto },
  routes: [ReadsSibling, BookSeat],
})
class PickBranchRouter {
  route() {
    return [BookSeat];
  }
}

let seq = 0;
function undoInputErrors(flow: WorkflowOptions["flow"]) {
  seq += 1;
  @Workflow({
    name: `b-undo-${String(seq)}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow,
  })
  class TestWorkflow {}
  return checkWorkflow(TestWorkflow).errors.filter(
    ({ code }) => code === "action.invalid-compensator-input",
  );
}

const pair = (first: typeof Noop, second: typeof Noop) =>
  onStart(TripStart)
    .inParallel([toAction(first), toAction(second)])
    .join();

describe("#1927: undo inputs of launch branches", () => {
  it("refuses a branch undo reading a sibling branch's output or the join's", () => {
    const sibling = undoInputErrors([pair(ReadsSibling, SiblingRoom).toFinish(TripDone)]);
    expect(sibling.map((v) => v.nodes)).toEqual([["reads-sibling-action", "undo-sibling-action"]]);
    expect(sibling[0]?.message).toContain("reads-sibling-action");
    expect(sibling[0]?.message).toContain("launch branch");
    expect(sibling[0]?.message).toContain(
      "— an undo of a branch reads only what the launch gave it and what it returned; ",
    );
    expect(sibling[0]?.message).toContain("sibling");
    expect(sibling[0]?.message).toContain("join");

    const after = undoInputErrors([
      pair(ReadsJoin, SiblingRoom).toAction(AfterJoin).toFinish(TripDone),
    ]);
    expect(after.map((v) => v.nodes)).toEqual([["reads-join-action", "undo-join-action"]]);
  });

  it("accepts what reached the launch and what the branch returned (with or without output)", () => {
    expect(undoInputErrors([pair(BookSeat, SiblingRoom).toFinish(TripDone)])).toEqual([]);
    expect(undoInputErrors([pair(BookNoOut, SiblingRoom).toFinish(TripDone)])).toEqual([]);
    expect(undoInputErrors([pair(OptUndoOk, SiblingRoom).toFinish(TripDone)])).toEqual([]);
    expect(
      undoInputErrors([pair(BadNoOut, SiblingRoom).toFinish(TripDone)]).map((v) => v.nodes),
    ).toEqual([["bad-no-out-action", "undo-bad-no-out-action"]]);
  });

  it("checks repeated branches against each copy's own return, not the join's list", () => {
    expect(undoInputErrors([pair(BookSeat, BookSeat).toFinish(TripDone)])).toEqual([]);
    expect(
      undoInputErrors([pair(RepeatReadsList, RepeatReadsList).toFinish(TripDone)]).map(
        (v) => v.nodes,
      ),
    ).toEqual([["repeat-list-action", "undo-repeat-list-action"]]);
  });

  it("checks branches that return a list (single-class, polymorphic slice) and optional launch inputs", () => {
    expect(undoInputErrors([pair(ListOk, SiblingRoom).toFinish(TripDone)])).toEqual([]);
    expect(
      undoInputErrors([pair(ListSingle, SiblingRoom).toFinish(TripDone)]).map((v) => v.nodes),
    ).toEqual([["list-single-action", "undo-list-single-action"]]);
    expect(undoInputErrors([pair(PolyOk, SiblingRoom).toFinish(TripDone)])).toEqual([]);
    expect(
      undoInputErrors([pair(PolyBad, SiblingRoom).toFinish(TripDone)]).map((v) => v.nodes),
    ).toEqual([["poly-bad-action", "undo-poly-bad-action"]]);
    expect(
      undoInputErrors([
        onStart(OptSeatStart)
          .inParallel([toAction(OptStartBad), toAction(SiblingRoom)])
          .join()
          .toFinish(TripDone),
      ]).map((v) => v.nodes),
    ).toEqual([["opt-start-bad-action", "undo-opt-start-bad-action"]]);
    expect(
      undoInputErrors([
        onStart(OptSeatStart)
          .inParallel([toAction(OptStartOk), toAction(SiblingRoom)])
          .join()
          .toFinish(TripDone),
      ]),
    ).toEqual([]);
  });

  it("checks branches that the launch may skip or choose", () => {
    const skipped = undoInputErrors([
      onStart(TripStart)
        .inParallel([toAction(ReadsSibling).onError(StepError, skip()), toAction(BookSeat)])
        .join()
        .toFinish(TripDone),
    ]);
    expect(skipped.map((v) => v.nodes)).toEqual([["reads-sibling-action", "undo-sibling-action"]]);

    const chosen = undoInputErrors([
      onStart(TripStart)
        .inParallel([
          toRouter(PickBranchRouter).chooseMany([toAction(ReadsSibling), toAction(BookSeat)]),
        ])
        .join()
        .toFinish(TripDone),
    ]);
    expect(chosen.map((v) => v.nodes)).toEqual([["reads-sibling-action", "undo-sibling-action"]]);
  });

  it("checks forEachItem branches with the item, the list, and the action's own return", () => {
    expect(
      undoInputErrors([
        onStart(SeatsStart)
          .forEachItem(toAction(ItemOk), { maxItems: 5 })
          .join()
          .toFinish(SeatsDone),
      ]),
    ).toEqual([]);
    expect(
      undoInputErrors([
        onStart(SeatsStart)
          .forEachItem(toAction(ItemBad), { maxItems: 5 })
          .join()
          .toFinish(SeatsDone),
      ]).map((v) => v.nodes),
    ).toEqual([["item-bad-action", "undo-item-bad-action"]]);
  });
});

describe("#1927 review: SlotStatus.Maybe after a failed join", () => {
  it("refuses a required undo input on an ordinary step after .join().onError(...)", () => {
    const bad = undoInputErrors([
      pair(OuterSeat, SiblingRoom)
        .onError(BookingError, toAction(OrdinaryMaybeBad).toFinish(TripFailed))
        .toFinish(TripDone),
    ]);
    expect(bad.map((v) => v.nodes)).toEqual([
      ["ordinary-maybe-bad-action", "undo-maybe-seat-action"],
    ]);
    expect(bad[0]?.message).toContain("at ordinary-maybe-bad-action after a failed join");
    expect(bad[0]?.message).toContain("optional(SeatDto)");
    expect(bad[0]?.message).not.toContain("after a failed join right after");
    expect(bad[0]?.message).not.toContain("sibling branches");
    expect(bad[0]?.message).not.toContain("Stryker");

    @Action({
      ...UNDO,
      name: "undo-maybe-list-seat-action",
      input: { seats: listOf(SeatDto) },
    })
    class ListMaybeUndo extends Noop {}
    @Action({
      ...DO,
      name: "ordinary-maybe-list-bad-action",
      input: { seats: optional(listOf(SeatDto)) },
      compensateWith: ListMaybeUndo,
    })
    class ListMaybeBad extends Noop {}
    @Action({
      ...DO,
      name: "make-seats-action",
      input: { trip: TripDto },
      output: listOf(SeatDto),
    })
    class MakeSeats extends Noop {}
    const badList = undoInputErrors([
      onStart(TripStart)
        .inParallel([toAction(MakeSeats), toAction(SiblingRoom)])
        .join()
        .onError(BookingError, toAction(ListMaybeBad).toFinish(TripFailed))
        .toFinish(TripDone),
    ]);
    expect(badList.map((v) => v.nodes)).toEqual([
      ["ordinary-maybe-list-bad-action", "undo-maybe-list-seat-action"],
    ]);
    expect(badList[0]?.message).toContain("declare optional(listOf(SeatDto))");
    expect(badList[0]?.message).not.toContain("instead of");

    expect(
      undoInputErrors([
        pair(OuterSeat, SiblingRoom)
          .onError(BookingError, toAction(OrdinaryMaybeOk).toFinish(TripFailed))
          .toFinish(TripDone),
      ]),
    ).toEqual([]);
  });

  it("suggests optional(SeatDto) — not optional(historyOf(SeatDto)) — for a Maybe historyOf input, and that remedy assembles", () => {
    const bad = undoInputErrors([
      pair(OuterSeat, SiblingRoom)
        .onError(BookingError, toAction(OrdinaryMaybeHistoryBad).toFinish(TripFailed))
        .toFinish(TripDone),
    ]);
    expect(bad.map((v) => v.nodes)).toEqual([
      ["ordinary-maybe-history-bad-action", "undo-maybe-history-seat-action"],
    ]);
    expect(bad[0]?.message).toContain("optional(SeatDto)");
    expect(bad[0]?.message).toContain("instead of historyOf(SeatDto)");
    expect(bad[0]?.message).not.toContain("optional(historyOf(");

    // Typed check: the suggested form compiles and assembles cleanly.
    @Action({
      ...UNDO,
      name: "undo-remedy-seat-action",
      input: { seat: optional(SeatDto) },
    })
    class RemedyUndo extends Noop {}
    @Action({
      ...DO,
      name: "ordinary-remedy-action",
      input: { seat: optional(SeatDto) },
      compensateWith: RemedyUndo,
    })
    class RemedyStep extends Noop {}

    expect(
      undoInputErrors([
        pair(OuterSeat, SiblingRoom)
          .onError(BookingError, toAction(RemedyStep).toFinish(TripFailed))
          .toFinish(TripDone),
      ]),
    ).toEqual([]);
  });

  it("refuses a required undo input on an inner launch branch after .join().onError(...)", () => {
    const bad = undoInputErrors([
      pair(OuterSeat, SiblingRoom)
        .onError(
          BookingError,
          toAction(MidStep)
            .inParallel([toAction(BranchMaybeBad), toAction(SiblingRoom)])
            .join()
            .toFinish(TripFailed),
        )
        .toFinish(TripDone),
    ]);
    expect(bad.map((v) => v.nodes)).toEqual([
      ["branch-maybe-bad-action", "undo-maybe-seat-action"],
    ]);
    expect(bad[0]?.message).toContain(
      "at the launch branch branch-maybe-bad-action after a failed join",
    );
    expect(bad[0]?.message).toContain("optional(SeatDto)");
    expect(bad[0]?.message).toContain(
      " — a launch branch also sees nothing from its sibling branches or the join",
    );

    expect(
      undoInputErrors([
        pair(OuterSeat, SiblingRoom)
          .onError(
            BookingError,
            toAction(MidStep)
              .inParallel([toAction(BranchMaybeOk), toAction(SiblingRoom)])
              .join()
              .toFinish(TripFailed),
          )
          .toFinish(TripDone),
      ]),
    ).toEqual([]);
  });
});
