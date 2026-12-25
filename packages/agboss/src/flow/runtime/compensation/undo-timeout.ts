import { handedOverReason } from "../../../app/handed-over.js";
import { timeoutOn } from "../../../infrastructure/clock.js";
import type { CompensationEntry } from "../../compensation.js";
import { outcomeUnknown } from "../runners/action.js";
import type { UndoSite } from "./undo.js";
import type { Milliseconds } from "../../../units/index.js";
import type { ActionDeclaration } from "../../decorators/declaration.js";

/**
 * An undo's bound (#1462): the undo action's own `timeout` — what the static worst case of a
 * rollback sums — else `compensationTimeout`, which is never exceeded by it.
 */
export function undoTimeoutOf(
  compensationTimeout: Milliseconds,
  declaration: ActionDeclaration,
): Milliseconds {
  const own = declaration.options.timeout;
  return own === undefined
    ? compensationTimeout
    : (Math.min(own, compensationTimeout) as Milliseconds);
}

/**
 * `work` against the undo's own timeout: it rejects with the timeout's error (the outcome is
 * unknown, `StepError.ActionOutcomeUnknown`) the moment it fires, so a hung undo never holds the
 * rollback beyond its bound (#1462); the orphaned `execute` sees its signal aborted.
 */
export function racedWith<T>(work: Promise<T>, expired: AbortSignal): Promise<T> {
  const late = new Promise<never>((_resolve, reject) => {
    const fail = (): void => {
      reject(expired.reason as Error);
    };
    if (expired.aborted) fail();
    else expired.addEventListener("abort", fail);
  });
  return Promise.race([work, late]);
}

/** The clean-up signal: the bound, a lost lease, the app's stop — never the execution's cancel. */
export function cleanUpSignalOf(
  site: UndoSite,
  entry: Pick<CompensationEntry, "compensator">,
  declaration: ActionDeclaration,
): {
  readonly signal: AbortSignal;
  readonly handedOver: AbortSignal;
  readonly expired: AbortSignal;
  release: () => void;
} {
  const bound = undoTimeoutOf(site.timeout, declaration);
  const timeout = timeoutOn(site.clock, bound, () => outcomeUnknown(entry.compensator, bound));
  const handedOver = new AbortController();
  const run = site.execution.signal;
  const watch = (): void => {
    const reason = handedOverReason(run);
    if (reason !== undefined) handedOver.abort(reason);
  };
  if (run.aborted) watch();
  else run.addEventListener("abort", watch);
  return {
    signal: AbortSignal.any([timeout.signal, handedOver.signal]),
    handedOver: handedOver.signal,
    expired: timeout.signal,
    release: (): void => {
      timeout.release();
      run.removeEventListener("abort", watch);
    },
  };
}
