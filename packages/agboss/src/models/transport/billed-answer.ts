import { withPartialSpend, type PartialSpend } from "./stream-partial.js";

/**
 * The rule of every billed call: a provider that answered 2xx has billed the call, whatever becomes of the answer.
 * `read` makes a result of it; anything it throws — a body that is no JSON, an answer of another shape, an abort
 * between two requests — carries what the call had `spent` by then, on an error of this call's own. `spent` is asked
 * when `read` fails, so it says what was known at that moment; none when nothing was billed yet.
 */
export async function billedAnswer<T>(
  spent: (error: unknown) => PartialSpend | undefined,
  read: () => T | Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const spend = spent(error);
    throw spend === undefined ? error : withPartialSpend(error, spend);
  }
}
