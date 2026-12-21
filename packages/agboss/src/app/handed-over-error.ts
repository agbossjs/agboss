import { ApplicationStoppingError } from "../core/errors.js";
import { isHandOverError } from "../core/error-families/hand-over.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { ExecutionLeaseLostError } from "./lease-lost.js";

/*
 * Which errors are a hand-over, apart from what records one (`handed-over.ts`, which needs the step's frame): the frame's
 * interrupt cleanups ask `isHandedOver`, so this module must not reach `flow/context/frame.ts` — an import cycle
 * frame → interrupt-cleanup → handed-over → frame let two concurrent lazy loads of the core wait on each other under
 * vitest's module runner (#1614).
 */

/**
 * Work that stopped without failing (#265): its instance lost the tree's lease
 * (`ExecutionLeaseLostError`), or stopped and interrupted it (`ApplicationStoppingError`, the
 * shutdown timeout passed), or an external system fenced one of its writes (`ExecutionError.Fenced`,
 * #471 — found anywhere in the error's cause chain). Another instance continues the tree: it reaches
 * neither `.onError` nor the record (which stays `running`), and the tree keeps its keys.
 */
export const isHandedOver = (error: unknown): boolean =>
  error instanceof ExecutionLeaseLostError ||
  error instanceof ApplicationStoppingError ||
  isHandOverError(error) ||
  fencedErrorOf(error) !== undefined;

/** A write an external system refused (#471): a store's `ExecutionError.Fenced`, or the family's (#1317c). */
export type FencedRefusalError = ExecutionError.Fenced;

/**
 * The fenced refusal behind `error` (#471): the error itself, or one in its `cause` chain or an
 * `AggregateError`'s `errors` (a driver that wraps it, `Promise.any`) — cycles are walked once. The
 * error found is returned as it is: `fence.fencedError()`'s `ExecutionError.Fenced` (#1317c) stays
 * the family's, never rebuilt as another class.
 */
export const fencedErrorOf = (error: unknown): FencedRefusalError | undefined =>
  errorOfClass(error, ExecutionError.Fenced);

/** The first error of `type` in `error`'s cause chain (an `AggregateError`'s too); cycles are walked once. */
export function errorOfClass<T extends Error>(
  error: unknown,
  type: abstract new (...args: never[]) => T,
): T | undefined {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const next = pending.shift();
    // `undefined` and `null` are neither errors nor of `type`: they fall through every check below
    if (seen.has(next)) continue;
    seen.add(next);
    if (next instanceof type) return next;
    if (next instanceof AggregateError) pending.push(...(next.errors as unknown[]));
    if (next instanceof Error) pending.push(next.cause);
  }
  return undefined;
}
