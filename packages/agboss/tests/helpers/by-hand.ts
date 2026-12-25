/** A promise a test settles itself. */
export interface ByHand<TValue> {
  readonly promise: Promise<TValue>;
  readonly resolve: (value: TValue) => void;
  readonly reject: (error: Error) => void;
}

export function byHand<TValue>(): ByHand<TValue> {
  let resolve: ByHand<TValue>["resolve"] = () => undefined;
  let reject: ByHand<TValue>["reject"] = () => undefined;
  const promise = new Promise<TValue>((resolved, rejected) => {
    resolve = resolved;
    reject = rejected;
  });
  // one nobody waits for any more is no unhandled rejection
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}
