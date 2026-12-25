import { describe, expect, it } from "vitest";
import { Application } from "../../../src/application/application.js";
import type { ExecutionOutput } from "../../../src/app/types.js";
import type { Class } from "../../../src/components/injection.js";
import { Integer } from "../../../src/dto/index.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import type { PathBuilder } from "../../../src/flow/path-builder.js";
import { listOf, StepError } from "../../../src/index.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { execute } from "../../helpers/flow.js";
import {
  actionOf,
  bookingOf,
  finishOf,
  RequestDto,
  routerOf,
  startOf,
  undoOf,
  workflowOf,
} from "../fixtures/booking-steps.js";
import { TEST_BUDGETS } from "../fixtures/budgets.js";
import {
  onAction,
  onStart,
  onWorkflow,
  side,
  toAction,
  toFinish,
  toWorkflow,
} from "../fixtures/paths.js";

/**
 * #1756 (S6) — a booking that runs several times has an open entry for each run, and one visit of its undo action closes the
 * newest only. The check refuses a side path that undoes it once; each way out it names undoes every run exactly once, here
 * on the real runtime: in a loop, in `.forEachItem` and as copies in `.inParallel`.
 */

class ItemDto {
  @Integer({ prompt: "the item's number" })
  id!: number;
}

class BookedDto {
  @Integer({ prompt: "the booking's number" })
  id!: number;
}

type Repeat = "loop" | "forEachItem" | "inParallel";

interface Trip {
  readonly repeat: Repeat;
  /** The payment's `.onError`: it runs the undo action once, or only finishes; without it there is no side path. */
  readonly sidePath?: "undoes-once" | "finishes";
  /** Each booking is a child workflow of its own. */
  readonly isChild?: boolean;
  /** Each booking is committed before the next. */
  readonly isCommitted?: boolean;
}

/** The ids booked and undone, in order. */
interface Seen {
  readonly booked: number[];
  readonly undone: number[];
}

interface Built {
  readonly start: Class;
  readonly workflows: readonly [Class, ...Class[]];
  readonly seen: Seen;
}

const REPEATS = ["loop", "forEachItem", "inParallel"] as const;
const TIMES: Readonly<Record<Repeat, number>> = { loop: 3, forEachItem: 3, inParallel: 2 };

const Commit = actionOf("commit-action");

/** The undo action and the booking it undoes; the booking reads an item of the list, or the request. */
function bookingPair({ repeat, isCommitted }: Trip, seen: Seen): { undo: Class; book: Class } {
  const undo = undoOf(
    "undo-action",
    { input: { booking: BookedDto } },
    ({ booking }: { readonly booking: BookedDto }) => {
      seen.undone.push(booking.id);
    },
  );
  const book = bookingOf(
    "book-action",
    undo,
    {
      input: { from: repeat === "forEachItem" ? ItemDto : RequestDto },
      output: BookedDto,
      ...(isCommitted === true ? { committedBy: Commit } : {}),
    },
    () => {
      const id = seen.booked.length + 1;
      seen.booked.push(id);
      return { id };
    },
  );
  return { undo, book };
}

/** The payment, which always fails, and its side path. */
function paying(
  path: PathBuilder,
  { sidePath, repeat }: Trip,
  undo: Class,
  pay: Class,
): PathBuilder {
  const failed = finishOf("failed-workflow-finish");
  const handled =
    sidePath === undefined
      ? path.toAction(pay)
      : path
          .toAction(pay)
          .onError(
            StepError,
            sidePath === "finishes" ? toFinish(failed) : toAction(undo).toFinish(failed),
          );
  return handled.toFinish(finishOf(`${repeat.toLowerCase()}-paid-workflow-finish`));
}

/** The booking in a loop: it runs, and a router sends the path back to it until it ran three times. */
function loopFlow(trip: Trip, start: Class, booking: Class, pay: Class, undo: Class, seen: Seen) {
  const more = routerOf("more-router", [booking, pay], { maxVisits: 5 }, () =>
    seen.booked.length < TIMES.loop ? booking : pay,
  );
  const isChild = trip.isChild === true;
  const again = isChild ? toWorkflow(booking) : toAction(booking);
  const booked = isChild ? onWorkflow(booking) : onAction(booking);
  const next = trip.isCommitted === true ? booked.toAction(Commit) : booked;
  return [
    isChild ? onStart(start).toWorkflow(booking) : onStart(start).toAction(booking),
    next
      .toRouter(more)
      .onRoute(again)
      .onRoute(paying(side(), trip, undo, pay)),
  ];
}

function built(trip: Trip): Built {
  const seen: Seen = { booked: [], undone: [] };
  const { undo, book } = bookingPair(trip, seen);
  const start = startOf("trip-workflow-start");
  const isItem = trip.repeat === "forEachItem";
  const kid = workflowOf("booking-workflow", [
    onStart(startOf("booking-workflow-start", isItem ? ItemDto : RequestDto))
      .toAction(book)
      .toFinish(finishOf("booking-workflow-finish", BookedDto)),
  ]);
  const booking = trip.isChild === true ? kid : book;
  const step = () => (trip.isChild === true ? toWorkflow(booking) : toAction(booking));
  const pay = actionOf(
    "pay-action",
    { input: { bookings: trip.repeat === "loop" ? BookedDto : listOf(BookedDto) } },
    () => {
      throw new Error("payment refused");
    },
  );
  const items = actionOf("items-action", { output: listOf(ItemDto) }, () => [
    { id: 1 },
    { id: 2 },
    { id: 3 },
  ]);
  const flows: Readonly<Record<Repeat, () => readonly PathBuilder[]>> = {
    loop: () => loopFlow(trip, start, booking, pay, undo, seen),
    forEachItem: () => [
      paying(
        onStart(start).toAction(items).forEachItem(step(), { takeFirst: 5 }).join(),
        trip,
        undo,
        pay,
      ),
    ],
    inParallel: () => [paying(onStart(start).inParallel([step(), step()]).join(), trip, undo, pay)],
  };
  const workflow = workflowOf("trip-workflow", flows[trip.repeat]());
  return { start, workflows: trip.isChild === true ? [workflow, kid] : [workflow], seen };
}

const errorsOf = ({ workflows }: Built) =>
  workflows.flatMap((workflow) => checkWorkflow(workflow).errors);

/** One execution on the real runtime; an execution that fails gives its error. */
async function runOf({ start, workflows }: Built): Promise<ExecutionOutput | Error> {
  @Application({
    name: "trip-application",
    version: "1.0.0",
    workflows: [...workflows],
    modelProvider: TestModelProvider,
    budgets: TEST_BUDGETS,
  })
  class TripApplication {}
  const app = await createTestAppWith(TripApplication);
  try {
    return await execute(app, start, { id: 1 });
  } catch (error) {
    return error as Error;
  } finally {
    await app.close();
  }
}

const sorted = (ids: readonly number[]): readonly number[] => [...ids].sort((a, b) => a - b);

/** Vitest's 5 s default is no measure of an application built and closed on a loaded machine. */
describe.each(REPEATS)(
  "#1756: a booking that runs several times: %s",
  { timeout: 60_000 },
  (repeat) => {
    it("a side path that undoes it once is refused, and the message names the ways out", () => {
      const errors = errorsOf(built({ repeat, sidePath: "undoes-once" })).filter(
        ({ code }) => code === "flow.uncompensated-action",
      );

      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toContain(
        "trip-workflow: the .onError(StepError, …) side path after pay-action can reach failed-workflow-finish with a run of book-action still open — book-action can be open several times, and one visit of undo-action undoes only the newest. Run book-action in a child workflow of its own, or leave out this .onError: the framework then undoes every run. In a loop, committedBy before the next run also works",
      );
    });

    it("without the side path the framework undoes every run exactly once, and the execution fails", async () => {
      const trip = built({ repeat });
      expect(errorsOf(trip)).toEqual([]);

      const ended = await runOf(trip);

      expect(ended).toBeInstanceOf(Error);
      expect(trip.seen.booked).toHaveLength(TIMES[repeat]);
      expect(sorted(trip.seen.undone)).toEqual(sorted(trip.seen.booked));
    });

    it("with a child workflow for each booking every one is undone exactly once, and the side path finishes", async () => {
      const trip = built({ repeat, sidePath: "finishes", isChild: true });
      expect(errorsOf(trip)).toEqual([]);

      const ended = await runOf(trip);

      expect(ended).not.toBeInstanceOf(Error);
      expect(trip.seen.booked).toHaveLength(TIMES[repeat]);
      expect(sorted(trip.seen.undone)).toEqual(sorted(trip.seen.booked));
    });
  },
);

describe("#1756: a booking in a loop, committed before the next", { timeout: 60_000 }, () => {
  it("is accepted, and a payment that fails undoes none of them", async () => {
    const trip = built({ repeat: "loop", sidePath: "finishes", isCommitted: true });
    expect(errorsOf(trip)).toEqual([]);

    const ended = await runOf(trip);

    expect(ended).not.toBeInstanceOf(Error);
    expect(trip.seen.booked).toHaveLength(TIMES.loop);
    expect(trip.seen.undone).toEqual([]);
  });
});
