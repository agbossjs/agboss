import { StoreError } from "../core/error-families/store-errors.js";
import type { Milliseconds } from "../units/index.js";
import type { Clock } from "./clock.js";

/**
 * How long the work of a fenced effect ran inside its store call (#1878). A call that ran out of time says that the store did not answer,
 * unless the work itself used the time up: a model asked inside the transaction outruns the store's timeout under every holder, and each of
 * them pays for it again. Such a timeout is no outage, so a takeover it leads to counts.
 */

type Work = () => unknown;

/** The share of a store call's time limit from which on the work inside it, not the store, is what used the limit up. */
export const SLOW_WORK_SHARE = 0.5;
/** The same in words: every message that tells of such a work says it with these. */
export const SLOW_WORK_TEXT = "took at least half of the limit";

/** What is known of a timed work: how long its runs took up to now, a store may run it again within one call; and what it threw. */
interface WorkTime {
  took(): number;
  threw?: { readonly error: unknown };
}

const timeOf = new WeakMap<object, WorkTime>();
const ofSlowWork = new WeakSet<Error>();

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "then") === "function";

/** `work`, timed on `clock`; what it gives, a promise or not, is as it was. */
export function timedWork(clock: Pick<Clock, "monotonicNow">, work: Work): Work {
  let before = 0;
  let since: number | undefined;
  // the store's latest run of the work: one it gave up on may still end, and says nothing of this one
  let latest = 0;
  const running = (): number => (since === undefined ? 0 : clock.monotonicNow() - since);
  const ended = (): void => {
    before += running();
    since = undefined;
  };
  const time: WorkTime = { took: () => before + running() };
  const endedOf = (run: number, threw?: WorkTime["threw"]): void => {
    if (run !== latest) return;
    ended();
    if (threw !== undefined) time.threw = threw;
  };
  const timed = (): unknown => {
    // an attempt the store gave up on may still run when it runs the work again
    ended();
    // Stryker disable next-line AssignmentOperator: latest is only compared for equality with run, so decrementing yields the same distinct token per run
    latest += 1;
    const run = latest;
    const failed = (error: unknown): never => {
      endedOf(run, { error });
      throw error;
    };
    since = clock.monotonicNow();
    let result: unknown;
    try {
      result = work();
    } catch (error) {
      return failed(error);
    }
    if (isThenable(result))
      return Promise.resolve(result).then((value) => {
        endedOf(run);
        return value;
      }, failed);
    endedOf(run);
    return result;
  };
  timeOf.set(timed, time);
  return timed;
}

/**
 * Remembers of `error`, which ended the store call `work` ran in, whether the work used the call's limit up. It did not when the error has a
 * cause (a statement of the work ran out of its own time, so the store was slow), nor when the work threw it itself: it is another call's.
 * `limit` is what the call had by itself, when its error names a shorter time: what was left of its lease.
 */
export function tellOfWork(error: unknown, work: unknown, limit?: Milliseconds): void {
  if (!(error instanceof StoreError.CallTimeout)) return;
  const time = timeOf.get(Object(work) as object);
  if (time === undefined || error.cause !== undefined || time.threw?.error === error) return;
  if (time.took() >= (limit ?? error.timeout) * SLOW_WORK_SHARE) ofSlowWork.add(error);
}

/** Whether `error` is a timeout that the work inside the call used up. */
export const isOfSlowWork = (error: unknown): boolean =>
  error instanceof Error && ofSlowWork.has(error);
