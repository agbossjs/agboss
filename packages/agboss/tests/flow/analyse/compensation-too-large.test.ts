import { describe, expect, it } from "vitest";
import type { Class } from "../../../src/components/injection.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { StepError } from "../../../src/index.js";
import {
  actionOf,
  bookingOf,
  finishOf,
  startOf,
  undoOf,
  workflowOf,
} from "../fixtures/booking-steps.js";
import { onStart, toAction, toFinish } from "../fixtures/paths.js";
import { skippableTrip } from "../fixtures/skippable-trip.js";

/**
 * #1756 (C5) — a flow whose compensation walk does not end within its limit is refused, never passed: before, the walk stopped
 * at 20,000 states without a word, and 17 skippable bookings that nothing undoes were accepted. A flow too large for one walk is
 * walked in parts (#1749), so only bookings that share an undo action stay too large.
 */

/** The state limit is reached by all these flows: seconds on a loaded machine, not the 5 s default. */
const TIMEOUT = 60_000;

const errorsOf = (workflow: Class) => checkWorkflow(workflow).errors;
const codesOf = (workflow: Class): readonly string[] => errorsOf(workflow).map(({ code }) => code);

const bookings = (count: number): readonly string[] =>
  Array.from({ length: count }, (_, index) => `book-${String(index)}-action`);

describe("#1749: skippable bookings with an undo action each", { timeout: TIMEOUT }, () => {
  it.each([11, 14, 17])("%i of them, all undone newest first, are accepted", (steps) => {
    const [trip] = skippableTrip({ steps, onError: "undoes-all" });

    expect(errorsOf(trip)).toEqual([]);
  });

  it.each([
    [17, 0],
    [11, 20],
  ])(
    "%i of them, none undone, with %i read-only actions: one finding each",
    (steps, readOnlySteps) => {
      const [trip] = skippableTrip({ steps, onError: "undoes-none", readOnlySteps });

      const errors = errorsOf(trip);

      expect(new Set(errors.map(({ code }) => code))).toEqual(
        new Set(["flow.uncompensated-action"]),
      );
      expect(errors.map(({ nodes }) => nodes[1]).sort()).toEqual([...bookings(steps)].sort());
    },
  );
});

describe("#1756: bookings that share one undo action", { timeout: TIMEOUT }, () => {
  it("too many are refused by name: the undo action, five of them and the number of the rest; nodes has all", () => {
    const [trip] = skippableTrip({ steps: 17, onError: "undoes-none", hasSharedUndo: true });

    const errors = errorsOf(trip);

    expect(errors.map(({ code }) => code)).toEqual(["flow.analysis-too-large"]);
    const [tooLarge] = errors;
    const nodes = tooLarge?.nodes ?? [];
    expect([...nodes].sort()).toEqual([...bookings(17)].sort());
    expect(tooLarge?.message).toBe(
      `trip-workflow: the undo of its actions cannot be checked — more than 20000 combinations of open actions that share one undo action: undo-booking-action (compensates ${nodes
        .slice(0, 5)
        .join(
          ", ",
        )}, … 12 more). Give each an undo action of its own, commit a group of them earlier with committedBy, let an action decide inside itself instead of a router that skips it, or move a group into a child workflow`,
    );
  });

  it("steps that open nothing count too: 11 bookings and 20 read-only actions after them", () => {
    const [trip] = skippableTrip({
      steps: 11,
      onError: "undoes-none",
      hasSharedUndo: true,
      readOnlySteps: 20,
    });

    expect(codesOf(trip)).toContain("flow.analysis-too-large");
  });

  it("what the walk found before it stopped is reported too", () => {
    const [trip] = skippableTrip({ steps: 16, onError: "undoes-none", hasSharedUndo: true });

    const codes = codesOf(trip);

    expect(new Set(codes)).toEqual(
      new Set(["flow.uncompensated-action", "flow.analysis-too-large"]),
    );
    expect(codes.filter((code) => code === "flow.analysis-too-large")).toHaveLength(1);
  });

  it("are not walked when nothing can be found: no side path, no committer, no undo action on a path", () => {
    const [trip] = skippableTrip({ steps: 17, hasSharedUndo: true });

    expect(codesOf(trip)).toEqual([]);
  });

  it.each([
    ["each has its own undo action", { steps: 20, onError: "undoes-all" }],
    [
      "a group is committed earlier",
      { steps: 20, onError: "undoes-none", hasSharedUndo: true, committedEvery: 10 },
    ],
    [
      "a group is a child workflow",
      { steps: 20, onError: "undoes-none", hasSharedUndo: true, childEvery: 10 },
    ],
  ] as const)("are accepted when %s", (_way, trip) => {
    expect(skippableTrip(trip).map(codesOf).flat()).toEqual([]);
  });
});

describe("#1756: a flow is walked whenever a path rule can be broken", () => {
  const Undo = undoOf("undo-first-action");
  const UndoSecond = undoOf("undo-second-action");
  const Second = bookingOf("book-second-action", UndoSecond);

  it("by a side path of a join alone", () => {
    const First = bookingOf("book-first-action", Undo);
    const flow = onStart(startOf("join-workflow-start"))
      .toAction(First)
      .inParallel([toAction(actionOf("left-action")), toAction(actionOf("right-action"))])
      .join()
      .onError(StepError, toFinish(finishOf("failed-workflow-finish")))
      .toFinish(finishOf("ok-workflow-finish"));

    expect(codesOf(workflowOf("join-workflow", [flow]))).toContain("flow.uncompensated-action");
  });

  it("by an undo action on the normal path alone", () => {
    const First = bookingOf("book-first-action", Undo);
    const flow = onStart(startOf("order-workflow-start"))
      .toAction(First)
      .toAction(Second)
      .toAction(Undo)
      .toAction(UndoSecond)
      .toFinish(finishOf("ok-workflow-finish"));

    expect(codesOf(workflowOf("order-workflow", [flow]))).toEqual([
      "flow.compensation-out-of-order",
    ]);
  });
});

describe("#1756: committedBy that names the action itself or its undo action", () => {
  const selfCommitted = (options: object): Class =>
    actionOf("book-action", (self: Class) => ({
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      committedBy: self,
      ...options,
    }));

  const errorsWith = (booking: Class) =>
    errorsOf(
      workflowOf("trip-workflow", [
        onStart(startOf("trip-workflow-start"))
          .toAction(booking)
          .toAction(actionOf("pay-action"))
          .onError(StepError, toFinish(finishOf("failed-workflow-finish")))
          .toFinish(finishOf("ok-workflow-finish")),
      ]),
    );

  it("is [action.self-compensation], and no path rule reports the action again", () => {
    const errors = errorsWith(selfCommitted({ compensateWith: undoOf("undo-action") }));

    expect(errors.map(({ code }) => code)).toEqual(["action.self-compensation"]);
    expect(errors[0]?.nodes).toEqual(["book-action"]);
    expect(errors[0]?.message).toContain(
      "book-action: committedBy names the action itself — name a later @Action that commits it, or leave committedBy out (a finish then commits it)",
    );
  });

  it("the undo action as committer is refused too: a visit of it undoes one run and commits the others", () => {
    const Undo = undoOf("undo-action");

    const errors = errorsWith(selfCommitted({ compensateWith: Undo, committedBy: Undo }));

    expect(errors.map(({ code }) => code)).toEqual(["action.self-compensation"]);
    expect(errors[0]?.nodes).toEqual(["book-action"]);
    expect(errors[0]?.message).toContain(
      "book-action: committedBy names undo-action, its undo action: a visit of it undoes the newest run and commits every other — name a later @Action that commits it, or leave committedBy out (a finish then commits it)",
    );
  });

  it("an undo action that is undefined, as in a circular import, is one finding: no committer is named", () => {
    const booking = actionOf("book-action", {
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      compensateWith: undefined,
    });

    expect(errorsWith(booking).map(({ code }) => code)).toEqual([
      "action.compensator-not-an-action",
    ]);
  });

  it("without compensateWith it is only a committer without a compensator", () => {
    expect(errorsWith(selfCommitted({})).map(({ code }) => code)).toEqual([
      "action.committer-without-compensator",
    ]);
  });

  it("checks path rules when only one of multiple undoable actions has a committer", () => {
    const plainUndo = undoOf("plain-undo-action");
    const committedUndo = undoOf("committed-undo-action");
    const committer = actionOf("commit-action");
    const plain = actionOf("plain-action", {
      effect: "at-least-once",
      reason: "test double",
      compensateWith: plainUndo,
    });
    const committed = actionOf("committed-action", {
      effect: "at-least-once",
      reason: "test double",
      compensateWith: committedUndo,
      committedBy: committer,
    });
    const errors = errorsOf(
      workflowOf("mixed-workflow", [
        onStart(startOf("mixed-workflow-start"))
          .toAction(plain)
          .toAction(committed)
          .toFinish(finishOf("ok-workflow-finish")),
      ]),
    );
    expect(errors.map(({ code }) => code)).toContain("flow.uncommitted-action");
  });
});
