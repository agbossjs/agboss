import { describe, expect, it } from "vitest";
import type { Class } from "../../../src/components/injection.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { StepError } from "../../../src/index.js";
import {
  actionOf,
  bookingOf,
  finishOf,
  routerOf,
  startOf,
  undoOf,
  workflowOf,
} from "../fixtures/booking-steps.js";
import { onAction, onStart, toAction, toRouter } from "../fixtures/paths.js";

/**
 * #1756 — a payment that fails leads through a router back to the payment, or to the undo and a finish. The walk added the same
 * side path again on every lap, so its states never ended and the check ran out of memory on this flow of eight nodes.
 */
function tripWithRetry(isCommitted: boolean): Class {
  const Undo = undoOf("undo-action");
  const Commit = actionOf("commit-action");
  const Pay = actionOf("pay-action");
  const Book = bookingOf("book-action", Undo, isCommitted ? { committedBy: Commit } : {});
  const Pick = routerOf("pick-router", [Pay, Undo], { maxVisits: 3 });
  const Failed = finishOf("failed-workflow-finish");
  const retry = toRouter(Pick).onRoute(toAction(Pay)).onRoute(toAction(Undo).toFinish(Failed));
  return workflowOf("trip-workflow", [
    onStart(startOf("trip-workflow-start")).toAction(Book).toAction(Pay),
    onAction(Pay)
      .onError(StepError, retry)
      .toAction(Commit)
      .toFinish(finishOf("ok-workflow-finish")),
  ]);
}

const codesOf = (workflow: Class) => checkWorkflow(workflow).errors.map(({ code }) => code);

describe("#1756: a side path that leads back to the step that failed", () => {
  it("is accepted when the booking is committed or undone on every way out", () => {
    expect(codesOf(tripWithRetry(true))).toEqual([]);
  });

  it("without the committer the retried payment finishes with the booking owed: refused", () => {
    expect(codesOf(tripWithRetry(false))).toEqual(["flow.uncompensated-action"]);
  });
});
