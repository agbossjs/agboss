import type { Class } from "../../../src/components/injection.js";
import type { PathBuilder } from "../../../src/flow/path-builder.js";
import { StepError } from "../../../src/index.js";
import {
  actionOf,
  bookingOf,
  finishOf,
  routerOf,
  startOf,
  undoOf,
  workflowOf,
} from "./booking-steps.js";
import { onAction, onRouter, onStart, onWorkflow, side, toAction, toFinish } from "./paths.js";
import { itemAt } from "./item-at.js";

/**
 * #1756 — a trip of `steps` bookings, each run or skipped by a router of its own, then `pay-action`: every combination of open
 * bookings reaches the payment, so a walk that follows all of them doubles its states with each step.
 */
export interface SkippableTrip {
  readonly steps: number;
  /** The payment's `.onError`: it undoes every booking newest first, or none. Without it there is no side path. */
  readonly onError?: "undoes-all" | "undoes-none";
  /** One undo action for all bookings, so the check follows them together; else each has its own. */
  readonly hasSharedUndo?: boolean;
  /** Read-only actions between the last booking and the payment. */
  readonly readOnlySteps?: number;
  /** Every booking runs: the action decides inside itself whether there is something to book. */
  readonly isAlwaysRun?: boolean;
  /** After so many bookings an action commits them. */
  readonly committedEvery?: number;
  /** So many bookings are a child workflow of their own. */
  readonly childEvery?: number;
}

type StepKind = "action" | "router" | "workflow" | "finish";

/** A step of the main path; with a `booking` it is the router that runs that booking or skips it. */
interface Step {
  readonly kind: StepKind;
  readonly component: Class;
  readonly booking?: Class;
}

const indices = (count: number, from = 0): readonly number[] =>
  Array.from({ length: count }, (_, index) => from + index);

const actionStep = (component: Class): Step => ({ kind: "action", component });

function goTo(path: PathBuilder, { kind, component }: Step): PathBuilder {
  if (kind === "action") return path.toAction(component);
  if (kind === "router") return path.toRouter(component);
  return kind === "workflow" ? path.toWorkflow(component) : path.toFinish(component);
}

/** The path that starts at a step two others lead to. */
function onStep({ kind, component }: Step): PathBuilder {
  if (kind === "router") return onRouter(component);
  return kind === "workflow" ? onWorkflow(component) : onAction(component);
}

/** The bookings `from`…, each behind its router unless every one runs; `next` is what follows the last. */
function bookingSteps(
  trip: SkippableTrip,
  undoActions: readonly Class[],
  from: number,
  size: number,
  next: Step,
): readonly Step[] {
  const committer =
    trip.committedEvery === undefined ? undefined : actionOf(`commit-${String(from)}-action`);
  const options = committer === undefined ? {} : { committedBy: committer };
  const last: readonly Step[] = committer === undefined ? [next] : [actionStep(committer), next];
  return indices(size, from)
    .reduceRight<readonly Step[]>((after, index) => {
      const booking = bookingOf(`book-${String(index)}-action`, itemAt(undoActions, index), options);
      if (trip.isAlwaysRun === true) return [actionStep(booking), ...after];
      const following = itemAt(after, 0).component;
      const router = routerOf(`pick-${String(index)}-router`, [booking, following]);
      return [{ kind: "router", component: router, booking }, ...after];
    }, last);
}

/** The paths of a main line of steps: a step two others lead to starts a path of its own, as the rules ask. */
function wired(
  start: PathBuilder,
  steps: readonly Step[],
  end: (path: PathBuilder) => PathBuilder,
): readonly PathBuilder[] {
  const paths: PathBuilder[] = [];
  let path = goTo(start, itemAt(steps, 0));
  steps.slice(1)
    .forEach((next, index) => {
      const { booking } = itemAt(steps, index);
      if (booking === undefined) {
        path = goTo(path, next);
        return;
      }
      paths.push(path.onRoute(goTo(toAction(booking), next))
        .onRoute(goTo(side(), next)));
      path = onStep(next);
    });
  // a finish both routes of the last router lead to has no path of its own
  const isEnded = steps.at(-1)?.kind === "finish" && steps.at(-2)?.booking !== undefined;
  return isEnded ? paths : [...paths, end(path)];
}

/** A group of bookings as a child workflow; its bookings are not steps of the parent. */
function childOf(
  trip: SkippableTrip,
  undoActions: readonly Class[],
  from: number,
  size: number,
): Class {
  const label = `leg-${String(from)}`;
  const end: Step = { kind: "finish", component: finishOf(`${label}-workflow-finish`) };
  const steps = bookingSteps(trip, undoActions, from, size, end);
  const start = onStart(startOf(`${label}-workflow-start`));
  return workflowOf(`${label}-workflow`, wired(start, steps, (path) => path));
}

/** What follows the payment: the side path the trip asks for, and the finish. */
function paid(path: PathBuilder, trip: SkippableTrip, undoActions: readonly Class[]): PathBuilder {
  const ok = finishOf("ok-workflow-finish");
  if (trip.onError === undefined) return path.toFinish(ok);
  const failed = finishOf("failed-workflow-finish");
  const undone = undoActions.toReversed()
    .reduce((sofar, undo) => sofar.toAction(undo), side());
  const sidePath = trip.onError === "undoes-all" ? undone.toFinish(failed) : toFinish(failed);
  return path.onError(StepError, sidePath)
    .toFinish(ok);
}

/** The trip's workflow, then its child workflows when it has them. */
export function skippableTrip(trip: SkippableTrip): readonly [Class, ...Class[]] {
  const shared = undoOf("undo-booking-action");
  const undoActions = indices(trip.steps)
    .map((index) => (trip.hasSharedUndo === true ? shared : undoOf(`undo-${String(index)}-action`)));
  const looks = indices(trip.readOnlySteps ?? 0)
    .map((index) =>
      actionStep(actionOf(`look-${String(index)}-action`)),
    );
  const size = trip.childEvery ?? trip.committedEvery ?? trip.steps;
  const starts = indices(trip.steps / size)
    .map((index) => index * size);
  const children =
    trip.childEvery === undefined
      ? []
      : starts.map((from) => childOf(trip, undoActions, from, size));
  const tail: readonly Step[] = [...looks, actionStep(actionOf("pay-action"))];
  const steps =
    trip.childEvery === undefined
      ? starts.reduceRight<readonly Step[]>((after, from) => {
          const next = itemAt(after, 0);
          return [...bookingSteps(trip, undoActions, from, size, next), ...after.slice(1)];
        }, tail)
      : [...children.map((component): Step => ({ kind: "workflow", component })), ...tail];
  const flow = wired(onStart(startOf("trip-workflow-start")), steps, (path) =>
    paid(path, trip, undoActions),
  );
  return [workflowOf("trip-workflow", flow), ...children];
}
