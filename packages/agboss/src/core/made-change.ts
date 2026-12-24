/**
 * What an error says of a change it came out of (#1626): whether it was thrown once the change had begun. Its class cannot say
 * so — `ValidationError.DtoInvalid` refuses a decision before anything is written, and may as well come from a step the
 * recorded answer woke — so the calls that write and then go on mark what they throw after the write. Read by whoever
 * tells a caller that nothing was changed.
 */
const left = new WeakSet<object>();

/** `error`, marked as thrown once a change had begun; a throw that is no object cannot be marked. */
export function duringChange<TError>(error: TError): TError {
  if (typeof error === "object" && error !== null) left.add(error);
  return error;
}

/** What `work` answers; what it throws is marked: the change it is part of had begun. */
export async function withinChange<TResult>(work: () => Promise<TResult>): Promise<TResult> {
  try {
    return await work();
  } catch (error) {
    throw duringChange(error);
  }
}

/** Whether `error` was thrown once a change had begun. */
export const leftByChange = (error: unknown): boolean =>
  typeof error === "object" && error !== null && left.has(error);
