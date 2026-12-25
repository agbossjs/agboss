/**
 * #1356: the file's mutex, the hold of a `runOnce`, the ambient transaction handle and the mark of a served
 * request, each on its own: what they refuse, with which error and which words, and what they leave behind.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdempotencyError } from "../../../src/core/error-families/effect-errors.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { heldTransaction } from "../../../src/infrastructure/sqlite/sqlite-hold.js";
import {
  ambientHoldScope,
  mutexOfSqliteFile,
  SqliteMutex,
} from "../../../src/infrastructure/sqlite/sqlite-mutex.js";
import {
  inSqliteOperation,
  outsideSqliteOperation,
  ServedGroups,
} from "../../../src/infrastructure/sqlite/sqlite-served.js";
import {
  controlsTransaction,
  SqliteTransactionScope,
  trustedOf,
  type SqliteTransactionHandle,
} from "../../../src/infrastructure/sqlite/sqlite-transaction.js";
import { seconds } from "../../../src/units/index.js";
import { temporarySqlitePath } from "../contracts/store-kinds.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const settle = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  return undefined;
};

const reasonOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function site() {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE rows (row TEXT)");
  return { database, mutex: new SqliteMutex<SqliteTransactionScope>(), owner: {} };
}

describe("#1356: the hold of a runOnce", () => {
  it("a work that ended the transaction itself fails the hold as poisoned, in words", async () => {
    const held = site();
    const error = await reasonOf(
      heldTransaction(
        held,
        () => {
          held.database.exec("COMMIT");
        },
        seconds(5),
      ),
    );
    expect(error).toBeInstanceOf(IdempotencyError.TransactionPoisoned);
    expect((error as Error).message).toContain("ended from inside `execute`");
  });

  it("a work past the cap is rolled back and fails as too long, naming the cap", async () => {
    const held = site();
    const error = await reasonOf(
      heldTransaction(held, () => new Promise<never>(() => undefined), seconds(0.03)),
    );
    expect(error).toBeInstanceOf(IdempotencyError.HoldTooLong);
    expect((error as Error).message).toContain("past its cap of 30 ms");
    expect(held.database.isTransaction).toBe(false);
  });

  it("a hold ends its cap timer however the work ended", async () => {
    const signals: AbortSignal[] = [];
    const sleep = systemClock.sleep.bind(systemClock);
    vi.spyOn(systemClock, "sleep").mockImplementation((delay, signal) => {
      if (signal !== undefined) signals.push(signal);
      return sleep(delay, signal);
    });
    const held = site();

    await heldTransaction(held, () => "ok", seconds(5));
    expect(signals.at(-1)?.aborted).toBe(true);

    await reasonOf(
      heldTransaction(
        held,
        () => {
          throw new Error("boom");
        },
        seconds(5),
      ),
    );
    expect(signals.at(-1)?.aborted).toBe(true);
    expect(signals).toHaveLength(2);
  });

  it("a work that throws before it returns a promise fails the hold with its error, and nothing is left unhandled", async () => {
    const held = site();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const failure = new Error("boom");
      const error = await reasonOf(
        heldTransaction(
          held,
          () => {
            throw failure;
          },
          seconds(0.02),
        ),
      );
      expect(error).toBe(failure);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("an error of a work that ended the transaction itself is the work's own", async () => {
    const held = site();
    const failure = new Error("boom");
    const error = await reasonOf(
      heldTransaction(
        held,
        () => {
          held.database.exec("COMMIT");
          throw failure;
        },
        seconds(5),
      ),
    );
    expect(error).toBe(failure);
  });

  it("a committed hold does not re-apply the renewals served inside it, a rolled back one does", async () => {
    const held = site();
    const renewals: string[] = [];
    await heldTransaction(
      held,
      () => {
        void held.mutex.ahead(held.owner, () => renewals.push("committed"), true);
      },
      seconds(5),
    );
    expect(renewals).toEqual(["committed"]);

    renewals.length = 0;
    await reasonOf(
      heldTransaction(
        held,
        () => {
          void held.mutex.ahead(held.owner, () => renewals.push("rolled back"), true);
          throw new Error("boom");
        },
        seconds(5),
      ),
    );
    expect(renewals).toEqual(["rolled back", "rolled back"]);
  });

  it("a COMMIT that fails on a broken deferred key is that error, and the transaction is rolled back", async () => {
    const held = site();
    held.database.exec("PRAGMA foreign_keys = ON");
    held.database.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
    held.database.exec(
      "CREATE TABLE child (parent INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
    );

    const error = await reasonOf(
      heldTransaction(
        held,
        (handle) => {
          handle.exec("INSERT INTO child VALUES (1)");
        },
        seconds(5),
      ),
    );

    expect((error as { errcode: number }).errcode & 0xff).toBe(19);
    expect(held.database.isTransaction).toBe(false);
    expect(held.database.prepare("SELECT count(*) AS n FROM child").get()).toEqual({ n: 0 });
  });

  it("a hold started inside another's is refused, in words", async () => {
    const held = site();
    const error = await reasonOf(
      heldTransaction(held, () => heldTransaction(held, () => "inner", seconds(5)), seconds(5)),
    );
    expect(error).toBeInstanceOf(IdempotencyError.NestedRunOnce);
    expect((error as Error).message).toContain("inside another's transaction");
  });
});

describe("#1356: the file's mutex", () => {
  const owner = {};

  it("the ambient scope is the open hold's once one is set, and none outside a hold or after it", async () => {
    const mutex = new SqliteMutex<object>();
    expect(ambientHoldScope()).toBeUndefined();
    const scope = { scope: true };
    let late: Promise<unknown> = Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mutex.hold(
      owner,
      async (hold) => {
        expect(ambientHoldScope()).toBeUndefined();
        hold.scope = scope;
        expect(ambientHoldScope()).toBe(scope);
        late = gate.then(() => ambientHoldScope());
        return Promise.resolve();
      },
      () => new Error("nested"),
    );
    release();
    expect(await late).toBeUndefined();
    expect(ambientHoldScope()).toBeUndefined();
  });

  it("a statement outside the hold's context while it is open is the unreachable error, not the inside one", async () => {
    const mutex = new SqliteMutex();
    let opened: () => void = () => undefined;
    const isOpen = new Promise<void>((resolve) => {
      opened = resolve;
    });
    let close: () => void = () => undefined;
    const closing = new Promise<void>((resolve) => {
      close = resolve;
    });
    const hold = mutex.hold(
      owner,
      async () => {
        opened();
        await closing;
      },
      () => new Error("nested"),
    );
    await isOpen;

    const error = settle(() => {
      mutex.assertMayRun(owner);
    });
    close();
    await hold;

    expect(error).not.toBeInstanceOf(IdempotencyError.OutsideTransaction);
    expect((error as Error).message).toContain(
      "unreachable: a statement ran on the SQLite connection while a runOnce transaction was open",
    );
  });

  it("a raw statement of the holder's own connection inside the hold is refused, in words; another connection's and a trusted one are not", async () => {
    const mutex = new SqliteMutex();
    await mutex.hold(
      owner,
      () => {
        const error = settle(() => {
          mutex.assertMayRun(owner);
        });
        expect(error).toBeInstanceOf(IdempotencyError.OutsideTransaction);
        expect((error as Error).message).toContain("write only through requireTransaction()");
        expect(
          settle(() => {
            mutex.assertMayRun({});
          }),
        ).toBeUndefined();
        expect(
          settle(() => {
            mutex.trusted(() => {
              mutex.assertMayRun(owner);
            });
          }),
        ).toBeUndefined();
        return Promise.resolve();
      },
      () => new Error("nested"),
    );
  });

  it("nothing is refused while no hold is open", () => {
    const mutex = new SqliteMutex();
    expect(
      settle(() => {
        mutex.assertMayRun(owner);
      }),
    ).toBeUndefined();
  });

  it("a continuation of a hold that ended is refused with the ended message, by every entry", async () => {
    const mutex = new SqliteMutex();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late: Promise<{ ahead: unknown; free: unknown; may: unknown }> = Promise.resolve({
      ahead: undefined,
      free: undefined,
      may: undefined,
    });
    await mutex.hold(
      owner,
      () => {
        late = gate.then(async () => ({
          ahead: await reasonOf(Promise.resolve().then(() => mutex.ahead(owner, () => "ran"))),
          free: await reasonOf(Promise.resolve().then(() => mutex.whenFree(() => "ran"))),
          may: settle(() => {
            mutex.assertMayRun(owner);
          }),
        }));
        return Promise.resolve();
      },
      () => new Error("nested"),
    );
    // a new hold of the same connection is open while the old one's continuation calls
    let seen: Awaited<typeof late> | undefined;
    await mutex.hold(
      owner,
      async () => {
        release();
        seen = await late;
      },
      () => new Error("nested"),
    );
    for (const refusal of [seen?.ahead, seen?.free, seen?.may]) {
      expect(refusal).toBeInstanceOf(IdempotencyError.OutsideTransaction);
      expect((refusal as Error).message).toContain("the runOnce this code runs in is over");
    }
  });

  it("an operation served ahead inside the holder's hold is kept as a renewal only when it says so", async () => {
    const mutex = new SqliteMutex();
    await mutex.hold(
      owner,
      () => {
        const work = () => "renewed";
        void mutex.ahead(owner, work);
        expect(mutex.active?.renewals).toBeUndefined();
        void mutex.ahead(owner, work, true);
        expect(mutex.active?.renewals).toEqual([work]);
        return Promise.resolve();
      },
      () => new Error("nested"),
    );
  });

  it("a hold that fails with no renewal serves its own error", async () => {
    const mutex = new SqliteMutex();
    const failure = new Error("boom");
    const error = await reasonOf(
      mutex.hold(
        owner,
        () => Promise.reject(failure),
        () => new Error("nested"),
      ),
    );
    expect(error).toBe(failure);
  });

  it("a waiter started by the end of a hold that opens a hold goes behind the waiters ahead of it", async () => {
    const mutex = new SqliteMutex();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opened: () => void = () => undefined;
    const isOpen = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const first = mutex.hold(
      owner,
      async () => {
        opened();
        await gate;
      },
      () => new Error("nested"),
    );
    await isOpen;
    let second: Promise<void> = Promise.resolve();
    const a = mutex.whenFree(() => {
      second = mutex.hold(
        {},
        () => {
          order.push("second hold");
          return Promise.resolve();
        },
        () => new Error("nested"),
      );
      order.push("a");
    });
    let activeAtB: unknown = "unset";
    const b = mutex.whenFree(() => {
      activeAtB = mutex.active;
      order.push("b");
    });
    release();
    await first;
    await Promise.all([a, b, second]);

    expect(activeAtB).toBeUndefined();
    expect(order).toEqual(["a", "b", "second hold"]);
  });

  it("the mutex of :memory: is its connection's alone, of a file one for every connection to it", () => {
    expect(mutexOfSqliteFile(":memory:")).not.toBe(mutexOfSqliteFile(":memory:"));
    const path = temporarySqlitePath();
    const mutex = mutexOfSqliteFile(path);
    expect(mutexOfSqliteFile(path)).toBe(mutex);
    expect(mutexOfSqliteFile(`${path}/../${path.split("/").at(-1) ?? ""}`)).toBe(mutex);
    expect(mutexOfSqliteFile(temporarySqlitePath())).not.toBe(mutex);
  });
});

describe("#1356: the mark of a served request", () => {
  it("a statement after an await outside a served group is refused, in words; a served one and another connection's are not", async () => {
    const owner = {};
    const groups = new ServedGroups(owner);
    await inSqliteOperation(owner, async () => {
      await Promise.resolve();
      const error = settle(() => {
        groups.assertServed();
      });
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(
        "unreachable: a statement of a SQLite repository operation ran after an await of it",
      );
      groups.served(() => {
        expect(
          settle(() => {
            groups.assertServed();
          }),
        ).toBeUndefined();
        groups.served(() => {
          expect(
            settle(() => {
              groups.assertServed();
            }),
          ).toBeUndefined();
        });
        expect(
          settle(() => {
            groups.assertServed();
          }),
        ).toBeUndefined();
      });
      // the group ended: its depth is given back
      expect(
        settle(() => {
          groups.assertServed();
        }),
      ).toBeInstanceOf(Error);
      expect(
        settle(() =>
          groups.served(() => {
            throw new Error("boom");
          }),
        ),
      ).toEqual(new Error("boom"));
      expect(
        settle(() => {
          groups.assertServed();
        }),
      ).toBeInstanceOf(Error);
    });
    // outside any operation nothing is refused
    expect(
      settle(() => {
        groups.assertServed();
      }),
    ).toBeUndefined();
    await inSqliteOperation({}, async () => {
      await Promise.resolve();
      expect(
        settle(() => {
          groups.assertServed();
        }),
      ).toBeUndefined();
    });
  });
});

describe("#1555: work outside every operation", () => {
  it("a continuation of work started outside an operation is not marked as one, whoever started it, and the work's value is returned", async () => {
    const owner = {};
    const groups = new ServedGroups(owner);
    const value = await inSqliteOperation(owner, async () => {
      const outside = outsideSqliteOperation(async () => {
        await Promise.resolve();
        expect(
          settle(() => {
            groups.assertServed();
          }),
        ).toBeUndefined();
        return "started outside";
      });
      // the operation's own continuation is still marked
      await Promise.resolve();
      expect(
        settle(() => {
          groups.assertServed();
        }),
      ).toBeInstanceOf(Error);
      return outside;
    });
    expect(value).toBe("started outside");
  });

  it("work started outside an operation stays outside after an operation of its own", async () => {
    const owner = {};
    const groups = new ServedGroups(owner);
    const refused = () =>
      settle(() => {
        groups.assertServed();
      });
    const seen = await inSqliteOperation(owner, () =>
      outsideSqliteOperation(async () => {
        const own = inSqliteOperation(owner, refused);
        const after = refused();
        await Promise.resolve();
        return { own, after, later: refused() };
      }),
    );
    expect(seen).toEqual({ own: expect.any(Error) as Error, after: undefined, later: undefined });
  });
});

describe("#1356: the transaction handle", () => {
  function scopeOf(open = true) {
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE rows (row TEXT)");
    if (open) database.exec("BEGIN IMMEDIATE");
    const scope = new SqliteTransactionScope(database, (inner) => inner());
    return { database, scope, handle: scope.handle };
  }

  it("a handle no hold made has no trusted runner", () => {
    const stranger: SqliteTransactionHandle = {
      prepare: () => {
        throw new Error("never");
      },
      exec: () => undefined,
    };
    const error = settle(() => trustedOf(stranger));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("unreachable: a handle that no hold made");
    const { scope } = scopeOf();
    expect(typeof trustedOf(scope.handle)).toBe("function");
  });

  it("run, get and all answer what the statement does", () => {
    const { handle } = scopeOf();
    expect(handle.prepare("INSERT INTO rows VALUES (?)").run("a").changes).toBe(1);
    handle.prepare("INSERT INTO rows VALUES (?)").run("b");
    expect(handle.prepare("SELECT row FROM rows WHERE row = ?").get("a")).toEqual({ row: "a" });
    expect(handle.prepare("SELECT row FROM rows ORDER BY row").all()).toEqual([
      { row: "a" },
      { row: "b" },
    ]);
  });

  it("a transaction-control statement is refused, in words, and poisons the handle", () => {
    const { handle, scope } = scopeOf();
    const error = settle(() => {
      handle.exec("COMMIT");
    });
    expect(error).toBeInstanceOf(IdempotencyError.NestedTransaction);
    expect((error as Error).message).toContain("a transaction-control statement");
    expect(scope.poison).toBeInstanceOf(IdempotencyError.TransactionPoisoned);
  });

  it("a statement that finds the transaction ended is refused, in words", () => {
    const { handle } = scopeOf(false);
    const error = settle(() => handle.prepare("SELECT 1").get());
    expect(error).toBeInstanceOf(IdempotencyError.TransactionPoisoned);
    expect((error as Error).message).toBe(
      "a statement ended the runOnce transaction: the effect is rolled back",
    );
  });

  it("the first failed statement poisons it, with its error as the cause, and every later statement is refused with it", () => {
    const { handle, scope } = scopeOf();
    const first = settle(() => handle.prepare("INSERT INTO missing VALUES (1)"));
    expect(first).toBeInstanceOf(Error);

    const later = settle(() => handle.prepare("SELECT 1"));
    expect(later).toBeInstanceOf(IdempotencyError.TransactionPoisoned);
    expect((later as Error).message).toContain("already failed");
    expect((later as { cause?: unknown }).cause).toBe(first);

    const poison = scope.poison;
    expect(poison).toBeInstanceOf(IdempotencyError.TransactionPoisoned);
    expect(poison?.message).toContain("the error was caught");
    expect((poison as { cause?: unknown }).cause).toBe(first);
  });

  it("a handle with no failed statement has no poison", () => {
    expect(scopeOf().scope.poison).toBeUndefined();
  });

  it("a closed handle refuses every statement, in words", () => {
    const { handle, scope } = scopeOf();
    scope.close();
    const error = settle(() => handle.prepare("SELECT 1"));
    expect(error).toBeInstanceOf(IdempotencyError.OutsideTransaction);
    expect((error as Error).message).toContain("the runOnce transaction is over");
  });
});

describe("#1356: what is transaction control", () => {
  it.each([
    ["COMMIT", true],
    ["end transaction", true],
    ["SELECT 1; END", true],
    ["  begin immediate", true],
    ["SELECT 1; COMMIT", true],
    ["SELECT 1;COMMIT", true],
    ["SELECT 1; -- note\n COMMIT", true],
    ["SELECT 1; /* note */ ROLLBACK", true],
    ["SELECT 1; \n\t savepoint a", true],
    ["/* a */ release a", true],
    ["SELECT commit FROM t", false],
    ["SELECT 1 COMMIT", false],
    ["INSERT INTO t VALUES ('; commit')", false],
    ["INSERT INTO t VALUES ('it''s; commit')", false],
    ['SELECT "; commit"', false],
    ['SELECT "a""b; commit"', false],
    ["SELECT `; commit`", false],
    ["SELECT `a``b; commit`", false],
    ["SELECT [; commit]", false],
    ["SELECT [a b; commit]", false],
    ["SELECT 1 -- ; commit\n", false],
    ["SELECT 1 /* ; commit */", false],
    ["SELECT 1 /* a */ ; /* ; commit", false],
    ["SELECT 'unterminated ; commit", false],
    ['SELECT "unterminated ; commit', false],
    ["SELECT `unterminated ; commit", false],
    ["SELECT [unterminated ; commit", false],
    ["SELECT 'a'; commit", true],
    ['SELECT "a"; commit', true],
    ["SELECT `a`; commit", true],
    ["SELECT [a]; commit", true],
    ["SELECT 1; /* a */ /* b */ commit", true],
    ["SELECT 1; -- a\n -- b\n commit", true],
    ["SELECT $1; commit", true],
    ["SELECT a_b$1 commit", false],
  ])("%j is %s", (sql, expected) => {
    expect(controlsTransaction(sql)).toBe(expected);
  });
});
