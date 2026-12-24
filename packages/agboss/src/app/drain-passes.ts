import { ResumeReason } from "../core/observability.js";
import type { TreeResume } from "../run/resume-map.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { observedPass } from "./observed-pass.js";
import { markTaken } from "./tree-resume.js";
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
import { markedInterruptOf } from "./interrupt-requests.js";
import { treeOf } from "./tree-ends.js";
import { announcedRest, executionEventAt } from "./run-events.js";
import { deferredEndOf } from "./deferred-end.js";
import { assertRestoredValuesFitOf } from "./restored-check.js";
import { heldOutputOf, raisedHold } from "./framework-hold.js";
import { heldUndoOutputOf, isUndoHeld } from "./held-undo.js";
import { holdReasonOf } from "./hold-reason.js";
import { HoldReason } from "../infrastructure/execution-hold.js";

/** What the passes of a drain call back on: the announcement. */
export interface DrainSteps {
  announce(reason: ResumeReason, resume: TreeResume | undefined, state: TreeState): Promise<void>;
}

/**
 * What a pass that rested ended: a cancel found at rest, a pause that a cancel or a stop met
 * meanwhile, a tree frozen from outside (#1341c); `undefined` when the drain goes on.
 */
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
    const ended = await requests.endedAnew(parts, state, run.held.lease);
    if (ended instanceof Error) throw ended;
    return ended;
  }
  return endedOrParked(parts, state, run);
}

/**
 * A rest no request ended (#1341c, #1694): a fenced holder's deferred failure or cancel is ended here
 * on a lease above the fence — never parked as a pause, unless the framework holds the tree —, else
 * a tree frozen from outside parks: nothing takes an answer or an expiry before `app.unpause`.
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

/**
 * The answers a pass took, marked and kept as passed; whether it moved none of them (`markTaken`). A tree frozen from
 * outside or held stopped before its steps: its lift continues it with the answers it had.
 */
async function answersTaken(
  parts: TreeMoveParts,
  resume: TreeResume | undefined,
  result: ExecutionOutput,
  passed: Set<string>,
): Promise<boolean> {
  if (resume === undefined) return false;
  const rests =
    result.status === ExecutionStatus.Paused &&
    !result.isExternallyPaused &&
    result.isHeld !== true;
  const isUnmoved = await markTaken(parts.deps, resume, rests);
  for (const pauseId of resume.pauseIds) passed.add(pauseId);
  return isUnmoved;
}

/**
 * The passes of a drain (Q58): each pass, the answers it took marked `Taken`, a cancel found at rest,
 * and the next answers or the due pauses' expiry (#941, I6), until the tree finishes, is stopped or cancelled, or rests with none left — its result.
 * A checkpoint no key opens (#1401) at any of those reads holds the tree (#1458) instead of ending it.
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

async function passesLoop(
  parts: TreeMoveParts,
  steps: DrainSteps,
  at: { readonly state: TreeState; readonly call: TreeCall },
  run: { readonly held: HeldPass; readonly first: PlannedPass },
): Promise<ExecutionOutput> {
  const { state, call } = at;
  let planned: PlannedPass | undefined = run.first;
  let result: ExecutionOutput;
  const track = { passed: new Set<string>(), tried: new Set<string>() };
  // a tree continued under another configuration than its checkpoint's: its values are checked once (#1458)
  await assertRestoredValuesFitOf(parts.deps, state);
  do {
    result = await observedPass(parts, state, call, run.held, planned.pass);
    // a pass a stop or a cancel ended took no answer: its pauses are closed with the tree's end
    // (`not taken`), never marked `Taken` as a pass that returned (#1341, as the throw it was)
    if (result.status === ExecutionStatus.Cancelled || result.status === ExecutionStatus.Stopped)
      return result;
    const isUnmoved = await answersTaken(parts, planned.resume, result, track.passed);
    const ended = await endedAtRest(parts, state, { ...run, result });
    if (ended !== undefined) return ended;
    const isPaused = result.status === ExecutionStatus.Paused;
    // a pass never rests on a due pause (#941, I6): the holder expires it before it lets go
    const next = isPaused ? await restedPassOf(parts, state, call, track) : undefined;
    // every look would run this pass again, tell the observers and write its rows: held for an operator instead (#333)
    if (next === undefined && isUnmoved)
      return heldAfter(parts, state, run.held, HoldReason.AnswerNotTaken);
    planned = next?.planned;
    if (next !== undefined) await steps.announce(next.reason, next.planned.resume, state);
  } while (planned !== undefined);
  return result;
}
