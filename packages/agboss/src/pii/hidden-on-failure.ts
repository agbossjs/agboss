/**
 * Hiding is done after the work: a step was run, a child finished, a payment was made. A value that cannot be hidden —
 * it nests too deep, a policy throws — is shown as nothing of it, and what was done stays done (#1763): an error here would
 * read as the step's failure, and its `.onError` would do the work again.
 */

/** What stands in place of a value that could not be hidden. */
export const NOT_HIDDEN = "<hidden: it could not be masked>";

/** What `hide` gives; `instead` when it throws. */
export function hiddenOr<T>(hide: () => T, instead: () => T): T {
  try {
    return hide();
  } catch {
    return instead();
  }
}

/** The same for a hiding that waits. */
export async function hiddenLaterOr<T>(hide: () => Promise<T>, instead: () => T): Promise<T> {
  try {
    return await hide();
  } catch {
    return instead();
  }
}
