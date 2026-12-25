/**
 * #1694 (Option B): the end a fenced holder defers. A holder whose own token is under its tree's fence
 * (an `Immediate` pause or the framework's hold raised `fencedThroughToken` to it) cannot undo: every
 * write of the undo would be refused as the pause. When its run fails or is cancelled there, it marks
 * the tree's undo under way (`@agboss/unwinding`, durable: a crash leaves it to the recovery sweep or
 * the next take), undoes nothing, writes no record and ends its pass as the pause — but the failure
 * is no pause: it is never announced as one, and at rest the tree is ended on a lease taken anew,
 * above the fence, the undo run there once and the record ended — never a step run again. Only a
 * tree the framework holds, or whose checkpoint no key opens, is parked instead: its mark is what a
 * later take ends it with.
 */

import { errorChainOf } from "../core/error-causes.js";

/** The pauses a fenced holder's unwind returned instead of undoing, with what ended its run. */
const deferredPauses = new WeakMap<Error, unknown>();
/** The paused outputs of such passes, with what ended their run: never announced as a pause. */
const deferredOutputs = new WeakMap<object, unknown>();

/** Keeps `pause` as the one a fenced holder's unwind returned for `cause`; `pause`. */
export function deferredPause<T extends Error>(pause: T, cause: unknown): T {
  deferredPauses.set(pause, cause);
  return pause;
}

/** What ended the run whose fenced unwind returned `error` (or an error in its cause chain); none: a pause of its own. */
export function deferredCauseOf(error: unknown): unknown {
  for (const current of errorChainOf(error, { limit: Number.POSITIVE_INFINITY }))
    if (deferredPauses.has(current)) return deferredPauses.get(current);
  return undefined;
}

/** Keeps `output` as the paused output of a pass that deferred its end for `cause`; `output`. */
export function deferredOutput<T extends object>(output: T, cause: unknown): T {
  deferredOutputs.set(output, cause);
  return output;
}

/** Whether `output` is a pass's that deferred its end: it is announced only if the tree really rests. */
export const isDeferredOutput = (output: object): boolean => deferredOutputs.has(output);

/** What ended the run of a pass that deferred its end; `undefined` for any other output. */
export const deferredEndOf = (output: object): unknown => deferredOutputs.get(output);

/**
 * #1700: the errors a tree was ended with at its rest (`endedDeferredAtRest`, a fenced holder's
 * deferred failure, #1694) — its record kept and its keys forgotten there. The pass that throws one
 * ends nothing again: a second record kept after the keys went would hold no values and overwrite
 * the first.
 */
const endedWith = new WeakSet<Error>();

/** Keeps `error` as one its tree was ended with; `error`. */
export function treeEndedWith(error: Error): Error {
  endedWith.add(error);
  return error;
}

/** Whether `error` is one its tree was already ended with (`treeEndedWith`). */
export const isTreeEndedWith = (error: unknown): boolean =>
  error instanceof Error && endedWith.has(error);
