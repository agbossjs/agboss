/** #1356: the clean attempt and the two transaction helpers of `sqlite-attempt.ts`, on a database in memory. */
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  CleanAttempt,
  inImmediateTransaction,
  joinedTransaction,
} from "../../../src/infrastructure/sqlite/sqlite-attempt.js";
import { currentOperation } from "../../../src/infrastructure/sqlite/sqlite-operation-rows.js";

const BUSY = 5;
const CONSTRAINT = 19;

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE rows (row TEXT)");
  return db;
}

/** A database whose COMMIT fails: a deferred foreign key left broken. */
function deferredKeyDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
  db.exec(
    "CREATE TABLE child (parent INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
  );
  return db;
}

const rowsOf = (db: DatabaseSync, table: string): number =>
  Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number | bigint }).n);

const errorOf = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("#1356: CleanAttempt", () => {
  it("is not running outside an attempt and is running inside it", () => {
    const attempt = new CleanAttempt(database());
    expect(attempt.isRunning).toBe(false);
    expect(attempt.run(() => attempt.isRunning)).toBe(true);
    expect(attempt.isRunning).toBe(false);
  });

  it("lock outside an attempt is false and begins nothing", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    expect(attempt.lock()).toBe(false);
    expect(db.isTransaction).toBe(false);
  });

  it("lock inside an attempt begins the transaction once and answers true each time", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    const answers = attempt.run(() => {
      const first = attempt.lock();
      const inTransaction = db.isTransaction;
      return { first, inTransaction, second: attempt.lock() };
    });
    expect(answers).toEqual({ first: true, inTransaction: true, second: true });
    expect(db.isTransaction).toBe(false);
  });

  it("lock answers true for a transaction the attempt began, even if the work has ended it", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    attempt.run(() => {
      attempt.lock();
      db.exec("COMMIT");
      expect(attempt.lock()).toBe(true);
      // not begun again: the work's own end of the transaction stands
      expect(db.isTransaction).toBe(false);
      // the attempt's COMMIT still finds a transaction
      db.exec("BEGIN");
    });
  });

  it("lock inside a transaction the work began itself is false and begins no second", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    attempt.run(() => {
      db.exec("BEGIN");
      expect(attempt.lock()).toBe(false);
      db.exec("COMMIT");
    });
  });

  it("a write statement takes the lock, a read does not", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    attempt.run(() => {
      attempt.beforeStatement("SELECT 1");
      expect(db.isTransaction).toBe(false);
      attempt.beforeStatement("INSERT INTO rows VALUES ('x')");
      expect(db.isTransaction).toBe(true);
    });
    expect(db.isTransaction).toBe(false);
  });

  it("a statement outside an attempt takes no lock", () => {
    const db = database();
    new CleanAttempt(db).beforeStatement("INSERT INTO rows VALUES ('x')");
    expect(db.isTransaction).toBe(false);
  });

  it("transaction control takes no lock, whatever else its text holds and however it is indented", () => {
    for (const sql of [
      "SAVEPOINT a; INSERT INTO rows VALUES (1)",
      "  SAVEPOINT a; INSERT INTO rows VALUES (1)",
      "\n\tRELEASE a; DELETE FROM rows",
      "commit; UPDATE rows SET row = 1",
    ]) {
      const db = database();
      const attempt = new CleanAttempt(db);
      attempt.run(() => {
        attempt.beforeStatement(sql);
        expect(db.isTransaction, sql).toBe(false);
      });
    }
  });

  it("a write that only mentions a control word takes the lock", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    attempt.run(() => {
      attempt.beforeStatement("INSERT INTO rows VALUES ('begin')");
      expect(db.isTransaction).toBe(true);
    });
    const other = database();
    const second = new CleanAttempt(other);
    second.run(() => {
      second.beforeStatement("UPDATE rows SET row = 'x' WHERE row = 'commit'");
      expect(other.isTransaction).toBe(true);
    });
  });

  it("a failed attempt without a write leaves the next attempt's first write in its own transaction", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    expect(
      errorOf(() =>
        attempt.run(() => {
          throw new Error("boom");
        }),
      ),
    ).toEqual(new Error("boom"));
    attempt.run(() => {
      attempt.beforeStatement("INSERT INTO rows VALUES ('x')");
      expect(db.isTransaction).toBe(true);
    });
    expect(db.isTransaction).toBe(false);
  });

  it("a committed attempt leaves the next attempt's first write in its own transaction", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    attempt.run(() => {
      attempt.beforeStatement("INSERT INTO rows VALUES ('a')");
      db.exec("INSERT INTO rows VALUES ('a')");
    });
    attempt.run(() => {
      attempt.beforeStatement("INSERT INTO rows VALUES ('b')");
      expect(db.isTransaction).toBe(true);
      db.exec("INSERT INTO rows VALUES ('b')");
    });
    expect(rowsOf(db, "rows")).toBe(2);
  });

  it("a failed attempt that owns the transaction rolls it back and rethrows the error", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    const failure = new Error("boom");
    const caught = errorOf(() =>
      attempt.run(() => {
        attempt.beforeStatement("INSERT INTO rows VALUES ('x')");
        db.exec("INSERT INTO rows VALUES ('x')");
        throw failure;
      }),
    );
    expect(caught).toBe(failure);
    expect(db.isTransaction).toBe(false);
    expect(rowsOf(db, "rows")).toBe(0);
  });

  it("a failed attempt leaves a transaction the work began itself to its owner", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    const caught = errorOf(() =>
      attempt.run(() => {
        db.exec("BEGIN");
        throw new Error("boom");
      }),
    );
    expect(caught).toEqual(new Error("boom"));
    expect(db.isTransaction).toBe(true);
    db.exec("ROLLBACK");
  });

  it("a COMMIT that fails on a broken deferred key is that error, rolled back", () => {
    const db = deferredKeyDatabase();
    const attempt = new CleanAttempt(db);
    const caught = errorOf(() => {
      attempt.run(() => {
        attempt.beforeStatement("INSERT INTO child VALUES (1)");
        db.exec("INSERT INTO child VALUES (1)");
      });
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { errcode: number }).errcode & 0xff).toBe(CONSTRAINT);
    expect(db.isTransaction).toBe(false);
    expect(rowsOf(db, "child")).toBe(0);
  });

  it("a busy answer after a row changed outside the attempt's transaction is an unknown outcome, sync and async", async () => {
    const busy = Object.assign(new Error("busy"), { errcode: BUSY });
    const db = database();
    const attempt = new CleanAttempt(db);
    const sync = errorOf(() =>
      attempt.run(() => {
        db.exec("INSERT INTO rows VALUES ('x')");
        throw busy;
      }),
    );
    expect(sync).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(sync).toMatchObject({
      store: "SqliteConnection",
      operation: "write",
      source: "transport",
      cause: busy,
    });

    const asynchronous = await attempt
      .run(async () => {
        db.exec("INSERT INTO rows VALUES ('y')");
        await Promise.resolve();
        throw busy;
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(asynchronous).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(asynchronous).toMatchObject({ operation: "write", cause: busy });
  });

  it("rows another operation wrote before the busy answer was looked at are not this one's: it stays busy, to be tried again", async () => {
    const busy = Object.assign(new Error("busy"), { errcode: BUSY });
    const db = database();
    const attempt = new CleanAttempt(db);
    const write = (): void => {
      attempt.beforeStatement("INSERT INTO rows VALUES ('other')");
      db.exec("INSERT INTO rows VALUES ('other')");
    };
    const refused = attempt.run(() => Promise.reject(busy)).then(undefined, (e: unknown) => e);
    attempt.run(write);
    // the rows of an operation that was rolled back are counted by SQLite too
    errorOf(() =>
      attempt.run(() => {
        write();
        throw new Error("boom");
      }),
    );

    expect(await refused).toBe(busy);
    expect(rowsOf(db, "rows")).toBe(1);
  });

  it("a busy answer after this operation's own rows were committed is an unknown outcome, whatever others wrote", async () => {
    const busy = Object.assign(new Error("busy"), { errcode: BUSY });
    const db = database();
    const attempt = new CleanAttempt(db);
    const write = (): void => {
      attempt.beforeStatement("INSERT INTO rows VALUES ('own')");
      db.exec("INSERT INTO rows VALUES ('own')");
    };
    const refused = attempt
      .run(() => {
        write();
        return Promise.reject(busy);
      })
      .then(undefined, (e: unknown) => e);
    attempt.run(write);

    expect(await refused).toBeInstanceOf(StoreError.OutcomeUnknown);
  });

  it("a busy answer with no row changed, and an error that is not busy, stay as they are", async () => {
    const busy = Object.assign(new Error("busy"), { errcode: BUSY });
    const other = Object.assign(new Error("other"), { errcode: 1 });
    const db = database();
    const attempt = new CleanAttempt(db);
    expect(
      errorOf(() =>
        attempt.run(() => {
          throw busy;
        }),
      ),
    ).toBe(busy);
    expect(
      errorOf(() =>
        attempt.run(() => {
          db.exec("INSERT INTO rows VALUES ('x')");
          throw other;
        }),
      ),
    ).toBe(other);
    const rejected = await attempt
      .run(async () => {
        await Promise.resolve();
        throw busy;
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejected).toBe(busy);
  });

  it("rows a failed step inside an operation wrote on its own are the operation's: a busy answer after them is an unknown outcome", async () => {
    const busy = Object.assign(new Error("busy"), { errcode: BUSY });
    const db = database();
    const attempt = new CleanAttempt(db);
    const refused = await attempt
      .run(async () => {
        await Promise.resolve();
        errorOf(() =>
          attempt.run(() => {
            // a write path that skipped the attempt: autocommitted, it stays
            db.exec("INSERT INTO rows VALUES ('x')");
            throw new Error("boom");
          }),
        );
        throw busy;
      })
      .then(undefined, (e: unknown) => e);

    expect(rowsOf(db, "rows")).toBe(1);
    expect(refused).toBeInstanceOf(StoreError.OutcomeUnknown);
  });

  it("what an ended operation started is a part of it no more, whether it answered or failed", async () => {
    const attempt = new CleanAttempt(database());
    const started: Promise<unknown>[] = [];
    const start = (): void => {
      started.push(Promise.resolve().then(() => currentOperation()));
    };

    attempt.run(start);
    errorOf(() =>
      attempt.run(() => {
        start();
        throw new Error("boom");
      }),
    );

    expect(await Promise.all(started)).toEqual([undefined, undefined]);
  });

  it("work that closes the file counts no rows on it: its answer, and its error, are its own", () => {
    const closing = database();
    expect(
      new CleanAttempt(closing).run(() => {
        closing.close();
        return "closed";
      }),
    ).toBe("closed");
    const failing = database();
    const failure = new Error("boom");
    expect(
      errorOf(() =>
        new CleanAttempt(failing).run(() => {
          failing.close();
          throw failure;
        }),
      ),
    ).toBe(failure);
  });

  it("an async result that resolves is the same value", async () => {
    const attempt = new CleanAttempt(database());
    await expect(attempt.run(() => Promise.resolve(7))).resolves.toBe(7);
  });

  it("a nested run, a run on a closed file and a run inside a transaction are the work itself", () => {
    const db = database();
    const attempt = new CleanAttempt(db);
    expect(attempt.run(() => attempt.run(() => "inner"))).toBe("inner");
    db.exec("BEGIN");
    expect(attempt.run(() => attempt.isRunning)).toBe(false);
    db.exec("ROLLBACK");
    db.close();
    expect(attempt.run(() => attempt.isRunning)).toBe(false);
  });
});

describe("#1356: inImmediateTransaction and joinedTransaction", () => {
  it("rolls back what work wrote and rethrows its error", () => {
    const db = database();
    const failure = new Error("boom");
    const caught = errorOf(() =>
      inImmediateTransaction(db, () => {
        db.exec("INSERT INTO rows VALUES ('x')");
        throw failure;
      }),
    );
    expect(caught).toBe(failure);
    expect(db.isTransaction).toBe(false);
    expect(rowsOf(db, "rows")).toBe(0);
  });

  it("an error of work that ended the transaction itself is rethrown as it is", () => {
    const db = database();
    const caught = errorOf(() =>
      inImmediateTransaction(db, () => {
        db.exec("COMMIT");
        throw new Error("boom");
      }),
    );
    expect(caught).toEqual(new Error("boom"));
  });

  it("commits what work wrote and returns its result", () => {
    const db = database();
    expect(
      inImmediateTransaction(db, () => {
        db.exec("INSERT INTO rows VALUES ('x')");
        return 5;
      }),
    ).toBe(5);
    expect(rowsOf(db, "rows")).toBe(1);
    expect(db.isTransaction).toBe(false);
  });

  it("a COMMIT that fails on a broken deferred key is that error", () => {
    const db = deferredKeyDatabase();
    const caught = errorOf(() => {
      inImmediateTransaction(db, () => {
        db.exec("INSERT INTO child VALUES (1)");
      });
    });
    expect((caught as { errcode: number }).errcode & 0xff).toBe(CONSTRAINT);
    expect(db.isTransaction).toBe(false);
  });

  it("a joined transaction releases its savepoint when work succeeds", () => {
    const db = database();
    db.exec("BEGIN");
    expect(joinedTransaction(db, () => "ok")).toBe("ok");
    expect(
      String(
        errorOf(() => {
          db.exec("ROLLBACK TO agboss_nested");
        }),
      ),
    ).toMatch(/no such savepoint/);
    db.exec("ROLLBACK");
  });

  it("a joined transaction undoes only its own statements when work fails", () => {
    const db = database();
    db.exec("BEGIN");
    db.exec("INSERT INTO rows VALUES ('outer')");
    const caught = errorOf(() =>
      joinedTransaction(db, () => {
        db.exec("INSERT INTO rows VALUES ('inner')");
        throw new Error("boom");
      }),
    );
    expect(caught).toEqual(new Error("boom"));
    expect(db.isTransaction).toBe(true);
    expect(db.prepare("SELECT row FROM rows").all()).toEqual([{ row: "outer" }]);
    expect(
      String(
        errorOf(() => {
          db.exec("ROLLBACK TO agboss_nested");
        }),
      ),
    ).toMatch(/no such savepoint/);
    db.exec("ROLLBACK");
  });

  it("a joined transaction whose work ended the transaction rethrows work's error", () => {
    const db = database();
    db.exec("BEGIN");
    const caught = errorOf(() =>
      joinedTransaction(db, () => {
        db.exec("ROLLBACK");
        throw new Error("boom");
      }),
    );
    expect(caught).toEqual(new Error("boom"));
  });
});
