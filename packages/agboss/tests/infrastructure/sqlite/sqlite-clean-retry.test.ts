/**
 * #1317c, review of 502ad948a: a lock wait retries an operation from a clean transaction, and no
 * SQLite path of the core fails fast under another process's lock.
 */
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { CleanAttempt } from "../../../src/infrastructure/sqlite/sqlite-attempt.js";
import { SqliteCheckpointSaver } from "../../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { whileBusy } from "../../../src/infrastructure/sqlite/sqlite-lock-wait.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";
import { unservedStatementsOf } from "./served-scan.js";

const pause = (length: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, length));

/** Two connections to one file that share no mutex (as two processes share none). */
function twoProcesses() {
  const path = temporarySqlitePath();
  const alias = join(dirname(path), "alias");
  symlinkSync(dirname(path), alias);
  return { holder: connectionTo(path), waiter: connectionTo(join(alias, "application.sqlite")) };
}

describe("#1317c: a lock-wait retry starts from a clean transaction", () => {
  it("an operation of two writes that meets another process's lock waits, then writes each row once", async () => {
    const { holder, waiter } = twoProcesses();
    holder.database.exec("CREATE TABLE IF NOT EXISTS rows (row TEXT)");
    holder.database.exec("BEGIN IMMEDIATE");
    let tries = 0;

    const waiting = waiter.gate(() => {
      tries += 1;
      waiter.database.prepare("INSERT INTO rows VALUES ('first')").run();
      waiter.database.prepare("INSERT INTO rows VALUES ('second')").run();
      return "done";
    });
    await pause(80);
    // nothing of the operation is on the file while it waits
    expect(holder.database.prepare("SELECT count(*) AS n FROM rows").get()).toEqual({ n: 0 });
    holder.database.exec("COMMIT");

    await expect(Promise.resolve(waiting)).resolves.toBe("done");
    expect(tries).toBeGreaterThan(1);
    expect(holder.database.prepare("SELECT row FROM rows ORDER BY rowid").all()).toEqual([
      { row: "first" },
      { row: "second" },
    ]);
  });

  it("the writes of one operation are one transaction: the lock is taken before the first, so a second connection cannot slip between them", async () => {
    const { holder, waiter } = twoProcesses();
    holder.database.exec("CREATE TABLE IF NOT EXISTS rows (row TEXT)");
    let between: unknown;

    await waiter.gate(() => {
      waiter.database.prepare("INSERT INTO rows VALUES ('first')").run();
      try {
        holder.database.exec("BEGIN IMMEDIATE");
      } catch (error) {
        between = error;
      }
      waiter.database.prepare("INSERT INTO rows VALUES ('second')").run();
    });

    expect(String(between)).toMatch(/locked/);
    expect(holder.database.prepare("SELECT count(*) AS n FROM rows").get()).toEqual({ n: 2 });
  });

  it("an operation that fails rolls back everything it wrote", () => {
    const connection = connectionTo(temporarySqlitePath());
    connection.database.exec("CREATE TABLE IF NOT EXISTS rows (row TEXT)");

    expect(() =>
      connection.gate(() => {
        connection.database.prepare("INSERT INTO rows VALUES ('first')").run();
        throw new Error("second write failed");
      }),
    ).toThrow("second write failed");

    expect(connection.database.prepare("SELECT count(*) AS n FROM rows").get()).toEqual({ n: 0 });
  });

  it("connection.transaction inside an operation is part of its transaction (a savepoint of it)", async () => {
    const connection = connectionTo(temporarySqlitePath());
    connection.database.exec("CREATE TABLE IF NOT EXISTS rows (row TEXT)");

    await connection.gate(() => {
      connection.database.prepare("INSERT INTO rows VALUES ('before')").run();
      expect(() =>
        connection.transaction(() => {
          connection.database.prepare("INSERT INTO rows VALUES ('inner')").run();
          throw new Error("inner failed");
        }),
      ).toThrow("inner failed");
      connection.transaction(() => {
        connection.database.prepare("INSERT INTO rows VALUES ('after')").run();
      });
    });

    expect(connection.database.prepare("SELECT row FROM rows ORDER BY rowid").all()).toEqual([
      { row: "before" },
      { row: "after" },
    ]);
  });

  it("two transaction() calls of one operation are one transaction: a lock met at the first is met before any write", async () => {
    const { holder, waiter } = twoProcesses();
    holder.database.exec("CREATE TABLE IF NOT EXISTS rows (row TEXT)");
    holder.database.exec("BEGIN IMMEDIATE");

    const waiting = waiter.gate(() => {
      waiter.transaction(() => waiter.database.prepare("INSERT INTO rows VALUES ('a')").run());
      waiter.transaction(() => waiter.database.prepare("INSERT INTO rows VALUES ('b')").run());
    });
    await pause(60);
    holder.database.exec("COMMIT");
    await waiting;

    expect(holder.database.prepare("SELECT row FROM rows ORDER BY rowid").all()).toEqual([
      { row: "a" },
      { row: "b" },
    ]);
  });
});

describe("#1317c: the guard — a busy answer after rows changed is never retried", () => {
  it("total_changes moved before the busy answer: StoreError.OutcomeUnknown, the call is not run again", async () => {
    const path = temporarySqlitePath();
    const alias = join(dirname(path), "alias");
    symlinkSync(dirname(path), alias);
    const database = new DatabaseSync(path);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("CREATE TABLE rows (row TEXT)");
    const other = new DatabaseSync(join(alias, "application.sqlite"));
    other.exec("PRAGMA busy_timeout = 0");
    database.exec("PRAGMA busy_timeout = 0");
    const attempt = new CleanAttempt(database);
    let tries = 0;

    // a write path that skipped the attempt (an autocommit statement, then the lock lost to another)
    const failed = await Promise.resolve()
      .then(async () => {
        await whileBusy(database, () => {
          attempt.run(() => {
            tries += 1;
            database.prepare("INSERT INTO rows VALUES ('first')").run();
            other.exec("BEGIN IMMEDIATE");
            try {
              database.prepare("INSERT INTO rows VALUES ('second')").run();
            } finally {
              other.exec("ROLLBACK");
            }
          });
        });
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failed).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(tries).toBe(1);
    expect(database.prepare("SELECT row FROM rows").all()).toEqual([{ row: "first" }]);
    database.close();
    other.close();
  });
});

describe("#1317c: no SQLite path of the core fails fast under another process's lock", () => {
  it("the cluster mirror's operations (inherited by the lease store) wait for the lock", async () => {
    const { holder, waiter } = twoProcesses();
    const clock = new VirtualClock();
    const leases = new SqliteExecutionLeaseRepository(
      waiter,
      storeClockOf(clock),
      applicationContextOf({
        name: "lock-wait",
        version: "1.0.0",
        instanceId: "instance-b",
        startedAt: clock.now(),
        profiles: ["test"],
      }),
    );
    const lease = {
      tenantId: "default",
      rootExecutionId: "execution-1",
      holderInstanceId: "instance-b",
      token: 1,
      expiresAt: new Date(60_000),
      remaining: 30_000,
    };
    holder.database.exec("BEGIN IMMEDIATE");

    const synced = leases.syncClusterLease(lease as never);
    await pause(60);
    holder.database.exec("COMMIT");

    await expect(synced).resolves.toMatchObject({ outcome: expect.any(String) });
    await expect(leases.mirroredLeaseOf(lease)).resolves.toMatchObject({ token: 1 });
  });

  it("the checkpoint saver's transactions wait for the lock", async () => {
    const { holder, waiter } = twoProcesses();
    const saver = new SqliteCheckpointSaver(waiter);
    holder.database.exec("BEGIN IMMEDIATE");

    const cleared = saver.deleteThread("thread-1");
    await pause(60);
    holder.database.exec("COMMIT");

    await expect(cleared).resolves.toBeUndefined();
  });
});

/** Every source file under `folder`, as paths relative to `root`. */
function sourcesUnder(folder: string, root = folder): string[] {
  return readdirSync(folder).flatMap((entry) => {
    const path = join(folder, entry);
    if (statSync(path).isDirectory()) return sourcesUnder(path, root);
    return path.endsWith(".ts") ? [relative(root, path)] : [];
  });
}

const SRC = join(__dirname, "..", "..", "..", "src");

/** A statement or transaction on a `SqliteConnection`, or a `DatabaseSync` of a file's own. */
const DIRECT =
  /\bconnection\.(?:database|transaction)\b|\bDatabaseSync\b|\bdatabase\.(?:exec|prepare)\(/;

const sourceOf = (file: string): string => readFileSync(join(SRC, file), "utf8");

/**
 * The review's guard (#1317c): with `busy_timeout = 0` a statement outside the gate fails at once
 * under another process's lock. A file of `src` outside `infrastructure/sqlite` that touches a
 * database is listed here with its reason; a new one fails the test until it is reviewed.
 */
const OUTSIDE_THE_GATE: Readonly<Record<string, string>> = {
  "core/actors/sqlite-actors.ts":
    "the actor index and rewrites of the file a store's own gated operation runs on (#1471): the statements of its writes, no operation of their own",
  "infrastructure/in-memory-demand-records.ts":
    "SELECTs of one root's record over the in-memory records' own turn store (`:memory:`), inside its onDatabase (#786): no file, no other connection",
  "infrastructure/live-lease.ts":
    "a helper taking the database; its caller is a gated outbound-call store operation",
  "infrastructure/turn-store-erase.ts":
    "one SELECT over the in-memory records' own turn store (`:memory:`), inside its onDatabase (#1689): no file, no other connection",
  "rag/sqlite-fts-fingerprint.ts":
    "one read-only SELECT over the RAG index's own file (see sqlite-fts-schema), never a write",
  "rag/sqlite-fts-open.ts":
    "opens the RAG index's own file (see sqlite-fts-schema); another connection's lock waited for with whileBusy (#1576)",
  "rag/sqlite-fts-schema.ts":
    "the RAG index is its own file with its own DatabaseSync and busy timeout, not the application's connection",
  "rag/sqlite-fts-write.ts": "the RAG index's own file (see sqlite-fts-schema)",
  "rag/sqlite-fts.ts": "the RAG index's own file (see sqlite-fts-schema)",
  "testing/proof-database.ts":
    "opens the database in memory of one proof with no test (#1625): no file and no other process, so no lock to wait on; it runs no statement, a SqliteConnection does",
  "testing/units/unit-rag-documents.ts":
    "a test's own in-memory index (`:memory:`, #996): no file, no other connection, so no lock to wait on",
  "storage/sqlite-schema-report.ts":
    "a read-only look at a file's stamp and leases over its own DatabaseSync (`agboss db status`, #1624): never the application's connection, never a write",
  "storage/sqlite-schema-standing.ts":
    "reads a file's stamp over the read-only DatabaseSync of `sqlite-schema-report.ts` (#1617): the standing of a schema, never the application's connection, never a write",
  "turns/builds-executions.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/builds-snapshots.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/builds-forget.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/builds-liveness.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/builds-rows.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/builds-stamp.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/builds.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/idle-threads.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/prune-turns.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/pause-answer-writes.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/schema.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/types.ts":
    "the turns store's type: hands its database to the erasure of its tables (#1471), no statement of its own",
  "turns/sqlite-store.ts":
    "the turns store is its own file with its own DatabaseSync, not the application's connection",
  "turns/status-log.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/summaries.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/threads.ts": "the turns store's own file (see turns/sqlite-store)",
  "turns/write-transaction.ts":
    "one write transaction for the turns store's own file (see turns/sqlite-store)",
  "turns/writes.ts": "the turns store's own file (see turns/sqlite-store)",
};

/** Classes of `infrastructure/sqlite` that use their connection and are not registered themselves. */
const REACHED_THROUGH_A_GATED_CLASS: Readonly<Record<string, string>> = {
  "infrastructure/sqlite/sqlite-pause-store.ts":
    "held by SqlitePausedExecutionRepository, whose every operation is gated",
  "infrastructure/sqlite/sqlite-paused-runs.repository.ts":
    "base of SqlitePauseStore (see sqlite-pause-store)",
  "infrastructure/sqlite/sqlite-pause-queries.repository.ts":
    "base of SqlitePauseStore (see sqlite-pause-store)",
  "infrastructure/sqlite/sqlite-pause-polls.ts":
    "base of SqlitePauseStore (see sqlite-pause-store)",
  "infrastructure/sqlite/sqlite-reflection-store.ts":
    "held by SqliteReflectionRollupRepository, whose every operation is served by the gate",
  "infrastructure/sqlite/sqlite-connection.ts":
    "the connection: the gate itself, and the startup schema work on its startup busy_timeout",
  "infrastructure/sqlite/sqlite-guard.ts": "the statement guard of the connection",
  "infrastructure/sqlite/sqlite-attempt.ts": "the gate's clean attempt",
  "infrastructure/sqlite/sqlite-hold.ts": "the hold: its BEGIN IMMEDIATE waits through whileBusy",
  "infrastructure/sqlite/sqlite-mutex.ts": "the file's mutex",
  "infrastructure/sqlite/sqlite-lock-wait.ts": "the wait itself",
  "infrastructure/sqlite/sqlite-transaction.ts":
    "the hold's handle: statements of the open transaction",
  "infrastructure/sqlite/sqlite-open.ts":
    "synchronous open: SQLite's own wait on the startup busy_timeout",
  "infrastructure/sqlite/sqlite-baseline-schema.ts":
    "synchronous start-up schema work, on the startup busy_timeout",
  "infrastructure/sqlite/sqlite-schema-version.ts":
    "synchronous start-up check, on the startup busy_timeout",
  "infrastructure/sqlite/sqlite-outcome.ts":
    "classifies the outcome of statements; runs none of its own",
  "infrastructure/sqlite/sqlite-child-queue-watch.ts":
    "the watch SqliteChildExecutionQueueRepository.watchQueued opens in a served group: every look goes through connection.serve",
};

describe("#1317c: a new direct SQLite caller cannot appear unreviewed", () => {
  const files = sourcesUnder(SRC);

  it("outside infrastructure/sqlite only the listed files touch a database, each with its reason", () => {
    const touching = files
      .filter((file) => !file.startsWith("infrastructure/sqlite/"))
      .filter((file) => DIRECT.test(sourceOf(file)))
      .sort();

    expect(touching).toEqual(Object.keys(OUTSIDE_THE_GATE).sort());
  });

  it("every class of infrastructure/sqlite that uses its connection is registered with sqliteImplementation, or is reached through one that is", () => {
    const ungated = files
      .filter((file) => file.startsWith("infrastructure/sqlite/"))
      .filter((file) => /\bclass\s+\w+/.test(sourceOf(file)))
      .filter((file) =>
        /this\.connection\b|connection\.(?:database|transaction)\b/.test(sourceOf(file)),
      )
      .filter((file) => !/\bsqliteImplementation\(/.test(sourceOf(file)))
      .sort();

    expect(ungated.filter((file) => !(file in REACHED_THROUGH_A_GATED_CLASS))).toEqual([]);
  });

  it("the listed files still exist and still touch a database (a stale entry is removed)", () => {
    for (const file of [...Object.keys(OUTSIDE_THE_GATE)])
      expect(DIRECT.test(sourceOf(file))).toBe(true);
  });
});

/** The gate itself: its statements are the queue's, the hold's and the attempt's own. */
const THE_GATE = new Set(
  [
    "sqlite-attempt.ts",
    "sqlite-gate.ts",
    "sqlite-guard.ts",
    "sqlite-hold.ts",
    "sqlite-lock-wait.ts",
    "sqlite-mutex.ts",
    "sqlite-served.ts",
  ].map((name) => `infrastructure/sqlite/${name}`),
);

/** Files of `infrastructure/sqlite` whose statements run on a database of their own, never on the application's connection. */
const A_DATABASE_OF_ITS_OWN: Readonly<Record<string, string>> = {
  "infrastructure/sqlite/sqlite-lease-wait.ts":
    "opens the file for itself with openSqliteDatabase before the application's connection exists and closes it (#1617): reads only, between two looks nothing is held",
};

describe("#1317: no statement of a SQLite operation runs after an await outside connection.serve", () => {
  const files = sourcesUnder(SRC);

  it("every file on the application's connection serves each group of statements after an await", () => {
    // the turn store runs on the application's connection too (sharedTurnStore), as does live-lease
    const scanned = files.filter(
      (file) =>
        (file.startsWith("infrastructure/sqlite/") &&
          !THE_GATE.has(file) &&
          !(file in A_DATABASE_OF_ITS_OWN)) ||
        file.startsWith("turns/") ||
        file === "infrastructure/live-lease.ts",
    );
    const unserved = scanned.flatMap((file) =>
      unservedStatementsOf(sourceOf(file)).map((found) => `${file}:${found}`),
    );

    expect(scanned.length).toBeGreaterThan(40);
    expect(unserved).toEqual([]);
  });

  it("a file excused for a database of its own opens it and never names the application's connection", () => {
    for (const file of Object.keys(A_DATABASE_OF_ITS_OWN)) {
      expect(sourceOf(file)).toMatch(/\bopenSqliteDatabase\(/);
      expect(sourceOf(file)).not.toMatch(/\bconnection\b|\bSqliteConnection\b/);
      expect(unservedStatementsOf(sourceOf(file))).not.toEqual([]);
    }
  });

  it("the scan bites: the shapes the bug hunt found are each reported", () => {
    const shapes = [
      // the outbound call's markCompleted before #1317: a member that opens a transaction, after an await
      `class A { #fenced() { return this.connection.transaction(() => 1); }
        async mark() { const { endedOf } = await this.changes; return this.#fenced(); } }`,
      // the checkpoint saver's put: the serde awaited, then the transaction
      `class B { async put() { await this.serde.dumpsTyped(1); this.connection.transaction(() => 1); } }`,
      // a helper handed the connection after an await
      `class C { async claim() { const m = await load(); return m.saved(this.connection, 1); } }`,
      // a loop: its second turn runs after the first turn's await
      `async function sweep(db) { for (const t of ts) { removal.run(t); await isEnded(t); } }`,
      // a stream: the gate never covers its body
      `class D { async *list() { yield this.connection.database.prepare("x").all(); } }`,
    ];

    for (const shape of shapes) expect(unservedStatementsOf(shape), shape).not.toEqual([]);
    expect(
      unservedStatementsOf(
        `class E { async put() { await x(); await this.connection.serve(() => db.prepare("y").run()); } }`,
      ),
    ).toEqual([]);
  });
});

describe("#1615: an operation of several served steps — a busy answer is tried again only while nothing of it is written", () => {
  const locked = () => Object.assign(new Error("database is locked"), { errcode: 5 });
  const settled = (pending: Promise<unknown>) => pending.then(undefined, (error: unknown) => error);
  const rowsOf = ({ database }: ReturnType<typeof connectionTo>) =>
    database.prepare("SELECT row FROM rows ORDER BY rowid").all();

  /** Two processes on one file with the table `rows`. */
  function onRows() {
    const both = twoProcesses();
    both.holder.database.exec("CREATE TABLE IF NOT EXISTS rows (row TEXT)");
    const write = (row: string) => (): void => {
      both.waiter.database.prepare("INSERT INTO rows VALUES (?)").run(row);
    };
    return { ...both, write };
  }

  it("a step served after an await wrote: the busy answer is an unknown outcome, the step is not written twice", async () => {
    const { waiter, write } = onRows();
    const failed = await settled(
      waiter.serve(async () => {
        await Promise.resolve();
        await waiter.serve(write("own"));
        throw locked();
      }),
    );

    expect(failed).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(rowsOf(waiter)).toEqual([{ row: "own" }]);
  });

  it("a step of a step, one that waited for a hold and one in a hold of its own are the operation's too", async () => {
    const steps = [
      (waiter: ReturnType<typeof connectionTo>, write: () => void) =>
        waiter.serve(async () => {
          await Promise.resolve();
          await waiter.serve(write);
        }),
      async (waiter: ReturnType<typeof connectionTo>, write: () => void) => {
        const held = waiter.held(() => pause(20));
        await waiter.serve(write);
        await held;
      },
      (waiter: ReturnType<typeof connectionTo>) =>
        waiter.held((handle) => {
          handle.prepare("INSERT INTO rows VALUES ('own')").run();
        }),
    ];
    for (const step of steps) {
      const { waiter, write } = onRows();
      const failed = await settled(
        waiter.serve(async () => {
          await Promise.resolve();
          await step(waiter, write("own"));
          throw locked();
        }),
      );

      expect(failed).toBeInstanceOf(StoreError.OutcomeUnknown);
      expect(rowsOf(waiter)).toEqual([{ row: "own" }]);
    }
  });

  it("a step that wrote nothing, or was rolled back, while another operation wrote: tried again, each row once", async () => {
    const { waiter, write } = onRows();
    let tries = 0;
    const done = waiter.serve(async () => {
      tries += 1;
      await Promise.resolve();
      if (tries > 1) return waiter.serve(write("own"));
      expect(() =>
        waiter.gate(() => {
          write("undone")();
          throw new Error("boom");
        }),
      ).toThrow("boom");
      await pause(10);
      throw locked();
    });
    await waiter.serve(write("other"));

    await done;
    expect(tries).toBe(2);
    expect(rowsOf(waiter)).toEqual([{ row: "other" }, { row: "own" }]);
  });

  it("a hold opened before the busy answer was looked at does not make it final: the operation waits and runs once", async () => {
    const { holder, waiter, write } = onRows();
    for (const turns of [0, 1, 2, 3, 4, 6]) {
      holder.database.exec("BEGIN IMMEDIATE");
      const row = String(turns);
      const waiting = settled(
        waiter.serve(
          () =>
            new Promise<void>((resolve) => {
              write(row)();
              resolve();
            }),
        ),
      );
      holder.database.exec("COMMIT");
      const held = waiter.held(async () => {
        for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
        await pause(5);
      });

      expect(await waiting).toBeUndefined();
      await held;
    }
    expect(rowsOf(waiter)).toHaveLength(6);
  });
});
