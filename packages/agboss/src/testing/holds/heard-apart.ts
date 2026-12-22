/**
 * Runs a listener of the held stores apart from the store call (#831): what it throws — a failed
 * `expect` in a test's `onOperation` — never becomes the store's answer, which the framework would
 * read as a store error (a retry, an ambiguous answer, a hand-over) and absorb; it is thrown again
 * on its own, an unhandled error the test run reports.
 */
export function heardApart(listen: () => void): void {
  try {
    listen();
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}
