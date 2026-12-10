/**
 * The workers of a run (#864 `--concurrency`, #884): `size` places, each with an id of its own
 * (`worker-1` … `worker-N`) that an attempt carries to its `beforeAttempt` / `afterAttempt` hooks, so a
 * hook resets the schema or the container of its worker and two attempts at once never share one.
 * `run` waits for a free worker and hands it to the task, and gives it back however the task ends. One
 * pool serves every suite of `--all`: the limit counts the attempts at once, not the attempts of a suite.
 */

/** The id of the n-th worker (from 1). */
export const workerIdOf = (n: number): string => `worker-${String(n)}`;

/**
 * A turn of the event loop, not only of the microtasks. A run on in-memory stubs awaits nothing but promises, so
 * without it the loop never turns for the whole run: the cleanup of every `AbortSignal.any` (a callback of a
 * `FinalizationRegistry`) never runs, each composed signal stays on its long-lived source, and the heap grows with
 * the number of attempts until V8 stops the process (a 5000-case benchmark died at 4 GB).
 */
const turnOfTheLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class EvalWorkers {
  readonly #free: string[];
  readonly #waiting: ((workerId: string) => void)[] = [];

  constructor(readonly size: number) {
    if (!Number.isInteger(size) || size < 1)
      throw new RangeError(`concurrency: a whole number from 1, got ${String(size)}`);
    this.#free = Array.from({ length: size }, (_, at) => workerIdOf(size - at));
  }

  /** Runs `task` on a free worker, the ones that asked first served first. */
  async run<T>(task: (workerId: string) => Promise<T>): Promise<T> {
    const workerId = await this.#take();
    try {
      return await task(workerId);
    } finally {
      await turnOfTheLoop();
      this.#give(workerId);
    }
  }

  #take(): Promise<string> {
    const free = this.#free.pop();
    if (free !== undefined) return Promise.resolve(free);
    return new Promise((resolve) => {
      this.#waiting.push(resolve);
    });
  }

  #give(workerId: string): void {
    const next = this.#waiting.shift();
    if (next === undefined) this.#free.push(workerId);
    else next(workerId);
  }
}

/**
 * Runs `task` on every item at once, each on a worker of the pool, and returns the results in the order
 * of the items. A task that throws does not leave the others running past the call: every one ends, then
 * the first failure is thrown.
 */
export async function onWorkers<TItem, TResult>(
  workers: EvalWorkers,
  items: readonly TItem[],
  task: (item: TItem, workerId: string) => Promise<TResult>,
): Promise<TResult[]> {
  const settled = await Promise.allSettled(
    items.map((item) => workers.run((workerId) => task(item, workerId))),
  );
  const results: TResult[] = [];
  for (const one of settled) {
    if (one.status === "rejected") throw one.reason;
    results.push(one.value);
  }
  return results;
}

/** The workers a run has: the given pool, else one of `concurrency` places (default 1); more than one needs isolated attempts. */
export function workersOf(options: {
  readonly workers?: EvalWorkers | undefined;
  readonly concurrency?: number | undefined;
  readonly isolateAttempts?: boolean | undefined;
}): EvalWorkers {
  const workers = options.workers ?? new EvalWorkers(options.concurrency ?? 1);
  if (workers.size > 1 && options.isolateAttempts === false)
    throw new RangeError("concurrency: more than one case at once needs isolateAttempts");
  return workers;
}
