/** #1356: the wait for another process's lock, on a clock the test moves: the pauses, the deadline, what is retried and what is not. */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import {
  assertLockWaitBudget,
  saidBy,
  startupLockTimeout,
  whileBusy,
  type LockTry,
} from "../../../src/infrastructure/sqlite/sqlite-lock-wait.js";
import { ms } from "../../../src/units/index.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const busy = (label = "busy"): Error => Object.assign(new Error(label), { errcode: 5 });

/** The wait on a clock that reads `readings` in turn (then the last one) and sleeps for nothing. */
function waitOn(readings: readonly number[], random = 0.5) {
  const lengths: number[] = [];
  let read = 0;
  vi.spyOn(systemClock, "monotonicNow").mockImplementation(
    () => readings[Math.min(read++, readings.length - 1)] ?? 0,
  );
  vi.spyOn(systemClock, "sleep").mockImplementation((length) => {
    lengths.push(length);
    if (lengths.length > 40) throw new Error("the wait never ends");
    return Promise.resolve();
  });
  vi.spyOn(Math, "random").mockReturnValue(random);
  return { lengths };
}

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1356: the budget of the lock wait and its errors", () => {
  it("refuses a hold that does not fit the wait, and a wait that does not fit the lease, saying so", () => {
    let caught: unknown;
    try {
      assertLockWaitBudget({ lease: ms(100), holdCap: ms(60), deadline: ms(50) });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError.Option);
    expect((caught as Error).message).toContain(
      "a hold of 60 ms must be shorter than the wait for the lock (50 ms), which must be shorter than the lease (100 ms)",
    );
    expect(() => {
      assertLockWaitBudget({ lease: ms(40), holdCap: ms(10), deadline: ms(50) });
    }).toThrow(ConfigError.Option);
    expect(() => {
      assertLockWaitBudget({ lease: ms(100), holdCap: ms(10), deadline: ms(50) });
    }).not.toThrow();
  });

  it("a startup's lock timeout names its window and keeps its cause", () => {
    const cause = new Error("busy");
    const error = startupLockTimeout(7, cause);
    expect(error).toBeInstanceOf(StoreError.LockTimeout);
    expect(error.message).toContain("stayed locked by another process for 7 ms");
    expect((error as { cause?: unknown }).cause).toBe(cause);
  });
});

describe("#1356: the tries after a busy answer", () => {
  const database = () => new DatabaseSync(":memory:");

  it("pauses a random part of a window that starts at 1, doubles and stops at 25", async () => {
    const { lengths } = waitOn([0]);
    let tries = 0;
    const result = await whileBusy(
      database(),
      () => {
        tries += 1;
        if (tries <= 9) throw busy();
        return "done";
      },
      ms(1_000_000),
    );

    expect(result).toBe("done");
    // 1 + floor(0.5 × window) for the windows 1, 2, 4, 8, 16, 25, 25, 25, 25
    expect(lengths).toEqual([1, 2, 3, 5, 9, 13, 13, 13, 13]);
  });

  it("the pause is never more than what is left of the deadline, and the deadline ends the wait with the last busy answer", async () => {
    const { lengths } = waitOn([0, 10, 99, 100], 0.999);
    const answers: Error[] = [];
    const error = await rejectionOf(
      Promise.resolve(
        whileBusy(
          database(),
          () => {
            const answer = busy(`busy ${String(answers.length)}`);
            answers.push(answer);
            throw answer;
          },
          ms(100),
        ),
      ),
    );

    expect(lengths).toEqual([1, 1]);
    expect(answers).toHaveLength(3);
    expect(error).toBeInstanceOf(StoreError.LockTimeout);
    expect((error as Error).message).toContain("stayed locked by another process for 100 ms");
    expect((error as { cause?: unknown }).cause).toBe(answers[2]);
  });

  it("an error that is not busy ends the wait as it is, and so does a busy answer inside a transaction", async () => {
    waitOn([0]);
    const other = new Error("other");
    let tries = 0;
    const error = await rejectionOf(
      Promise.resolve(
        whileBusy(database(), () => {
          tries += 1;
          if (tries === 1) throw busy();
          throw other;
        }),
      ),
    );
    expect(error).toBe(other);
    expect(tries).toBe(2);

    const inTransaction = database();
    inTransaction.exec("BEGIN");
    let attempts = 0;
    const answer = busy();
    expect(() =>
      whileBusy(inTransaction, () => {
        attempts += 1;
        throw answer;
      }),
    ).toThrow(answer);
    expect(attempts).toBe(1);
  });

  it("a promise that rejects busy is tried again, one that rejects otherwise is not, one that resolves is as it is", async () => {
    waitOn([0]);
    let tries = 0;
    const retried = await whileBusy(database(), () => {
      tries += 1;
      return tries === 1 ? Promise.reject(busy()) : Promise.resolve("done");
    });
    expect(retried).toBe("done");
    expect(tries).toBe(2);

    const other = new Error("other");
    let attempts = 0;
    const error = await rejectionOf(
      Promise.resolve(
        whileBusy(database(), () => {
          attempts += 1;
          return Promise.reject(other);
        }),
      ),
    );
    expect(error).toBe(other);
    expect(attempts).toBe(1);

    const promise = Promise.resolve("same");
    expect(await whileBusy(database(), () => promise)).toBe("same");
  });

  it("a try says whether its statements left a transaction open, however they ended; a file they closed has none", () => {
    const db = database();
    const current: LockTry = {};
    saidBy(current, db, () => {
      db.exec("BEGIN");
    })();
    expect(current.isInTransaction).toBe(true);
    expect(
      saidBy(current, db, () => {
        db.exec("ROLLBACK");
        return 7;
      })(),
    ).toBe(7);
    expect(current.isInTransaction).toBe(false);
    expect(() => {
      saidBy(current, db, () => {
        db.exec("BEGIN");
        throw busy();
      })();
    }).toThrow("busy");
    expect(current.isInTransaction).toBe(true);
    saidBy(current, db, () => {
      db.close();
    })();
    expect(current.isInTransaction).toBe(false);
  });

  it("a result that is no promise is returned at once, with no tick", () => {
    const value = { ready: true };
    expect(whileBusy(database(), () => value)).toBe(value);
  });
});
