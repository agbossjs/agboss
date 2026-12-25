/**
 * Leaf marker for a child or branch given up by its launch or parent (#1850, #1341): kept in its
 * own import-free module so `flow/context/interrupt-cleanup.ts` can read it without pulling in
 * `StepError` (which imports `flow/context/frame.ts`).
 */
const givenUp = new WeakSet<object>();

/** Aborts what runs for a child or a branch given up; `reason` as the signal shows it. */
export function giveUp(
  controller: AbortController,
  reason: object = new DOMException("This operation was aborted", "AbortError"),
): void {
  if (controller.signal.aborted) return;
  givenUp.add(reason);
  controller.abort(reason);
}

/** Whether a signal, or the one it follows, was aborted by `giveUp`. */
export function isGivenUp({ aborted, reason }: AbortSignal): boolean {
  return aborted && typeof reason === "object" && reason !== null && givenUp.has(reason as object);
}

/** Remembers `error` as the end of a child given up. */
export function asGivenUp<TError extends object>(error: TError): TError {
  givenUp.add(error);
  return error;
}

/** Whether `error` is the end of a child given up. */
export const isGivenUpEnd = (error: unknown): boolean =>
  typeof error === "object" && error !== null && givenUp.has(error);
