/**
 * #864 `--concurrency`: the pool of workers a run's cases run on — ids of their own, waiting in order,
 * given back however the task ends.
 */
import { describe, expect, it } from "vitest";
import { EvalWorkers, onWorkers, workersOf } from "../../src/eval/run/eval-workers.js";

const later = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("#864: EvalWorkers", () => {
  it("a pool of one has the worker-1 only, and runs its tasks one after the other", async () => {
    const workers = new EvalWorkers(1);
    const order: string[] = [];
    const gate = later();

    const first = workers.run(async (id) => {
      order.push(`first on ${id}`);
      await gate.promise;
      order.push("first done");
    });
    const second = workers.run((id) => {
      order.push(`second on ${id}`);
      return Promise.resolve();
    });
    await Promise.resolve();
    expect(order).toEqual(["first on worker-1"]);
    gate.resolve();
    await Promise.all([first, second]);

    expect(order).toEqual(["first on worker-1", "first done", "second on worker-1"]);
  });

  it("a pool of N hands out worker-1 … worker-N, never one twice at once, and gives one back to the first waiting", async () => {
    const workers = new EvalWorkers(2);
    const held: string[] = [];
    const gates = [later(), later(), later()];
    const tasks = gates.map((gate, at) =>
      workers.run(async (id) => {
        held.push(`${String(at)}:${id}`);
        await gate.promise;
      }),
    );
    await Promise.resolve();
    expect(held).toEqual(["0:worker-1", "1:worker-2"]);

    gates[1]?.resolve();
    await tasks[1];
    await Promise.resolve();
    expect(held).toEqual(["0:worker-1", "1:worker-2", "2:worker-2"]);
    gates[0]?.resolve();
    gates[2]?.resolve();
    await Promise.all(tasks);
  });

  it("a worker is given back when its task throws", async () => {
    const workers = new EvalWorkers(1);

    await expect(workers.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");

    expect(await workers.run((id) => Promise.resolve(id))).toBe("worker-1");
  });

  it("a size that is not a whole number from 1 is a RangeError", () => {
    for (const size of [0, -1, 1.5, Number.NaN])
      expect(() => new EvalWorkers(size)).toThrow(RangeError);
  });
});

describe("#864: onWorkers", () => {
  it("the results come in the order of the items, whichever ended first", async () => {
    const workers = new EvalWorkers(3);
    const delays = [30, 1, 10];

    const results = await onWorkers(workers, delays, async (delay, id) => {
      await new Promise((done) => setTimeout(done, delay));
      return `${String(delay)}@${id}`;
    });

    expect(results.map((one) => one.split("@")[0])).toEqual(["30", "1", "10"]);
  });

  it("a failure is thrown once every task ended: none is left running past the call", async () => {
    const workers = new EvalWorkers(2);
    const ended: string[] = [];

    await expect(
      onWorkers(workers, ["a", "b", "c"], async (item) => {
        if (item === "a") throw new Error("a failed");
        await new Promise((done) => setTimeout(done, 5));
        ended.push(item);
      }),
    ).rejects.toThrow("a failed");

    expect(ended).toEqual(["b", "c"]);
  });
});

describe("#864: workersOf", () => {
  it("one worker by default, N for --concurrency, the pool given for a run of suites", () => {
    const pool = new EvalWorkers(3);

    expect(workersOf({}).size).toBe(1);
    expect(workersOf({ concurrency: 4 }).size).toBe(4);
    expect(workersOf({ workers: pool, concurrency: 2 })).toBe(pool);
  });

  it("more than one at once needs isolated attempts", () => {
    expect(() => workersOf({ concurrency: 2, isolateAttempts: false })).toThrow(
      "more than one case at once needs isolateAttempts",
    );
    expect(workersOf({ concurrency: 1, isolateAttempts: false }).size).toBe(1);
  });

  it("the event loop turns between attempts that await nothing but promises, so AbortSignal.any is cleaned up (a 5000-case run died at 4 GB)", async () => {
    const workers = new EvalWorkers(1);
    let turns = 0;
    let running = true;
    const tick = (): void => {
      turns += 1;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);

    for (let at = 0; at < 20; at += 1) await workers.run(() => Promise.resolve());
    running = false;

    // a loop that only ran microtasks would have had no turn at all in the twenty attempts
    expect(turns).toBeGreaterThanOrEqual(10);
  });
});
