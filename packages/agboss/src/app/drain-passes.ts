import { ResumeReason } from "../core/observability.js";
import type { TreeResume } from "../run/resume-map.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { observedPass } from "./observed-pass.js";
import { markTaken, type PassAnswers } from "./tree-resume.js";
import { restedLeft } from "./recovery-pass.js";
import { restedPassOf } from "./tree-expiry.js";
import type {
  HeldPass,
  PlannedPass,
  TreeCall,
  TreeMoveParts,
  TreeState,
} from "./tree-move-types.js";
import { ExecutionStatus, type ExecutionOutput } from "./types.js";
import { parkedAtRest } from "./parked-output.js";
import { asHandOverOf, endedAtTakeOf } from "./take-end.js";
import { markedInterruptOf } from "./interrupt-requests.js";
import { treeOf } from "./tree-ends.js";
import { announcedRest, executionEventAt } from "./run-events.js";
import { deferredEndOf } from "./deferred-end.js";
import { assertRestoredValuesFitOf } from "./restored-check.js";
import { heldOutputOf, raisedHold } from "./framework-hold.js";
import { heldUndoOutputOf, isUndoHeld } from "./held-undo.js";
import { holdReasonOf } from "./hold-reason.js";
import { HoldReason } from "../infrastructure/execution-hold.js";

/** A pass that took no answers. */
const NOTHING_LEFT: PassAnswers = { isUnmoved: false, hasWorkBelow: false };

/** What the passes of a drain call back on: the announcement. */
export interface DrainSteps {
  announce(reason: ResumeReason, resume: TreeResume | undefined, state: TreeState): Promise<void>;
}

/** A pass that rested: cancel at rest, pause met by cancel/stop, or frozen tree (#1341c); else `undefined`. */
async function endedAtRest(
  parts: TreeMoveParts,
  state: TreeState,
  run: { readonly held: HeldPass; readonly result: ExecutionOutput },
): Promise<ExecutionOutput | undefined> {
  const { result } = run;
  const requests = await lazyLoad(import("./cancel-requests.js"));
  // a cancel found at rest ends the tree: the passes stop with its cancelled output
  const cancelled = await requests.endIfCancelledAtRest(parts, state, { result, ...run.held });
  if (cancelled !== undefined) return cancelled;
  // a tree parked by a pause that a cancel or a stop met meanwhile (its lease row's mark: a local
  // cancel writes no key) is ended here, not left parked with its request unanswered
  if (
    result.status === ExecutionStatus.Paused &&
    result.isExternallyPaused &&
    (await markedInterruptOf(parts.leases, treeOf(state))) !== undefined
  ) {
    // the unwind runs on a lease taken anew — at a token above the pause's fence, which the
    // parked holder's own token is under: the stale step stays fenced, the undo is not (#1341c)
    const localReason = parts.live.cancelReasonOf(state);
    const ended = await requests.endedAnew(parts, state, run.held.lease);
    if (ended instanceof Error) throw ended;
    if (
      ended.status === ExecutionStatus.Cancelled &&
      ended.reason === undefined &&
      localReason !== undefined
    )
      return { ...ended, reason: localReason };
    return ended;
  }
  return endedOrParked(parts, state, run);
}

/**
 * A rest no request ended (#1341c, #1694): ends a deferred failure/cancel on a lease above the fence,
 * or parks a tree frozen from outside until `app.unpause`.
 */
async function endedOrParked(
  parts: TreeMoveParts,
  state: TreeState,
  run: { readonly held: HeldPass; readonly result: ExecutionOutput },
): Promise<ExecutionOutput | undefined> {
  const { result } = run;
  const deferred = deferredEndOf(result);
  if (deferred !== undefined) {
    const { endedDeferredAtRest } = await lazyLoad(import("./deferred-rest.js"));
    const ended = await endedDeferredAtRest(parts, state, run.held, deferred);
    if (ended !== undefined) return ended;
  }
  const parked =
    result.status === ExecutionStatus.Paused
      ? await parkedAtRest(parts, state, result, run.held.lease)
      : undefined;
  // a deferred end the tree parks with (a held tree) is told now: the rest it really is
  if (deferred !== undefined && parked !== undefined)
    await announcedRest(parts.deps.observer, executionEventAt(state, parts.deps), parked);
  return parked;
}

/** The tree held at a rest or a plan that could not be read: the hold raised, told and parked. */
async function heldAfter(
  parts: TreeMoveParts,
  state: TreeState,
  held: HeldPass,
  reason: HoldReason,
  error?: unknown,
): Promise<ExecutionOutput> {
  const hold = await raisedHold(parts, state, reason, error);
  const output = await heldOutputOf(parts.deps, state, hold);
  await parts.deps.observer.onExecutionPause({
    ...executionEventAt(state, parts.deps),
    pending: [],
    isExternallyPaused: false,
    isHeld: true,
    holdReason: hold.reason,
  });
  return (await parkedAtRest(parts, state, output, held.lease)) ?? output;
}

/** Marks answers consumed by the checkpoint; unconsumed ones stay `Resolved`. Holds only on a normal business rest. */
async function answersTaken(
  parts: TreeMoveParts,
  resume: TreeResume | undefined,
  result: ExecutionOutput,
  passed: Set<string>,
): Promise<PassAnswers> {
  if (resume === undefined) return NOTHING_LEFT;
  const checksWaiting = result.status === ExecutionStatus.Paused;
  const answers = await markTaken(parts.deps, resume, checksWaiting);
  for (const pauseId of resume.pauseIds) passed.add(pauseId);
  const rests = checksWaiting && !result.isExternallyPaused && result.isHeld !== true;
  return { isUnmoved: rests && answers.isUnmoved, hasWorkBelow: answers.hasWorkBelow };
}

/**
 * Passes of a drain (Q58) until done, stopped, cancelled, or resting with no answers left (#941, I6).
 * Unreadable checkpoints (#1401) hold the tree (#1458) instead of ending it.
 */
export async function passesOf(
  parts: TreeMoveParts,
  steps: DrainSteps,
  at: { readonly state: TreeState; readonly call: TreeCall },
  run: { readonly held: HeldPass; readonly first: PlannedPass },
): Promise<ExecutionOutput> {
  try {
    return await passesLoop(parts, steps, at, run);
  } catch (error) {
    // #1763: the end at rest held the tree itself: raised, told and recorded on the lease it took
    if (isUndoHeld(error)) return heldUndoOutputOf(parts, at.state, error);
    const reason = holdReasonOf(error);
    if (reason === undefined) throw error;
    return heldAfter(parts, at.state, run.held, reason, error);
  }
}

/** A pass never rests on a due pause (#941, I6): the holder expires it before it lets go. */
const nextPassOf = (
  parts: TreeMoveParts,
  { state, call }: { readonly state: TreeState; readonly call: TreeCall },
  result: ExecutionOutput,
  track: Parameters<typeof restedPassOf>[3],
): ReturnType<typeof restedPassOf> =>
  result.status === ExecutionStatus.Paused
    ? restedPassOf(parts, state, call, track)
    : Promise.resolve(undefined);

/** Runs the same strict pre-pass check as a lease take before starting a pass; parks or ends immediately if stopped, cancelled, paused or held. */
async function passOrDone(
  parts: TreeMoveParts,
  at: { readonly state: TreeState; readonly call: TreeCall },
  run: { readonly held: HeldPass; readonly planned: PlannedPass },
): Promise<{ readonly result: ExecutionOutput; readonly isDone: boolean }> {
  const { state, call } = at;
  const { held, planned } = run;
  const ended = await endedAtTakeOf(parts, state, held.lease, {
    isBeforePass: true,
    isFirstPass: planned.isFirst,
    parkFirst: planned.parkFirst,
  });
  if (ended instanceof Error) throw ended;
  if (ended !== undefined) {
    held.lease.assertHeld();
    if (ended.status === ExecutionStatus.Paused)
      await announcedRest(parts.deps.observer, executionEventAt(state, parts.deps), ended);
    return { result: ended, isDone: true };
  }
  const result = await observedPass(parts, state, call, held, planned.pass);
  // a pass a stop or a cancel ended took no answer: its pauses are closed (`not taken`), never marked `Taken` (#1341)
  const isDone =
    result.status === ExecutionStatus.Cancelled || result.status === ExecutionStatus.Stopped;
  return { result, isDone };
}

async function passesLoop(
  parts: TreeMoveParts,
  steps: DrainSteps,
  at: { readonly state: TreeState; readonly call: TreeCall },
  run: { readonly held: HeldPass; readonly first: PlannedPass },
): Promise<ExecutionOutput> {
  const { state, call } = at;
  let planned: PlannedPass | undefined = run.first;
  let result: ExecutionOutput;
  let hasWorkBelow = false;
  const track = { passed: new Set<string>(), tried: new Set<string>() };
  // a tree continued under another configuration than its checkpoint's: its values are checked once (#1458)
  await assertRestoredValuesFitOf(parts.deps, state).catch((error: unknown) => {
    throw asHandOverOf(state, error);
  });
  do {
    const step = await passOrDone(parts, at, { held: run.held, planned });
    result = step.result;
    if (step.isDone) return result;
    const answers = await answersTaken(parts, planned.resume, result, track.passed);
    hasWorkBelow ||= answers.hasWorkBelow;
    const ended = await endedAtRest(parts, state, { ...run, result });
    if (ended !== undefined) return ended;
    const next = await nextPassOf(parts, { state, call }, result, track);
    // every look would run this pass again, tell the observers and write its rows: held for an operator instead (#333)
    if (next === undefined && answers.isUnmoved)
      return heldAfter(parts, state, run.held, HoldReason.AnswerNotTaken);
    planned = next?.planned;
    if (next !== undefined) await steps.announce(next.reason, next.planned.resume, state);
  } while (planned !== undefined);
  await restedLeft(parts, state, result, hasWorkBelow);
  return result;
}
