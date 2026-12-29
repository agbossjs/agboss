/**
 * #1471 AC7: after an erasure no byte of a SQLite file holds what was erased, also where SQLite moved a row and left the old copy.
 * The file is rewritten once per erasure, by whoever scrubs it next, and what keeps it from being rewritten is said.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { systemClock } from "../../src/infrastructure/clock.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { FileRewrite } from "../../src/infrastructure/sqlite/sqlite-rewrite.js";
import { SqliteDriver } from "../../src/storage/index.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { bytes, mb } from "../../src/units/index.js";
import { temporarySqlitePath } from "./contracts/store-kinds.js";
import {
  annErased,
  debtsOf,
  filled,
  imageOf,
  isInMainFile,
  ownerErased,
  seedWithCopy,
  storesOn,
  type Stores,
} from "./support/freed-bytes.js";

const NEVER = bytes(0);
const LONG_AGO = new Date(0);
let seed: number;
beforeAll(async () => {
  seed = await seedWithCopy();
}, 60_000);

const opened: { close: () => void }[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { close } of opened.splice(0)) close();
});

const stores = (...given: Parameters<typeof storesOn>): Stores => {
  const made = storesOn(...given);
  opened.push({
    close: () => {
      made.connection.onDestroy();
    },
  });
  return made;
};
/** Another process's connection, which waits for nothing. */
const otherOn = (path: string): DatabaseSync => {
  const other = new DatabaseSync(path, { timeout: 0 });
  opened.push({
    close: () => {
      other.close();
    },
  });
  return other;
};
/** A file with ann's roots erased, its rewrite still owed. */
const erased = async (...options: [Parameters<typeof storesOn>[1]?]): Promise<Stores> => {
  const made = stores(temporarySqlitePath(), ...options);
  await filled(made, seed);
  await annErased(made);
  return made;
};
/** How many times a file was rewritten since. */
const rewrites = (): (() => number) => {
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  return () => exec.mock.calls.filter(([sql]) => sql === "VACUUM").length;
};

describe("the unused part of a SQLite file after an erasure", () => {
  it("holds nothing of what was erased, and the rows of others are there", async () => {
    const made = await erased();
    const others = "SELECT execution_id, payload FROM root_execution_queue ORDER BY rowid";
    const before = made.connection.database.prepare(others).all();

    expect(await made.queue.scrubStorage()).toEqual({ file: made.path, isClean: true });

    expect(isInMainFile(made.path)).toBe(false);
    expect(before.length).toBeGreaterThan(0);
    expect(made.connection.database.prepare(others).all()).toEqual(before);
  });

  it("is rewritten once for all erasures before it, and not by a scrub with nothing owed", async () => {
    const made = await erased();
    await ownerErased(made, "bob");
    const count = rewrites();

    await made.queue.scrubStorage();
    await made.leases.scrubStorage();

    expect(count()).toBe(1);
    expect(debtsOf(made)).toEqual({ owed: 2, done: 2 });
  });

  it("is rewritten by one of two processes: the other finds the debt paid", async () => {
    const made = await erased();
    const second = stores(made.path);
    const count = rewrites();

    await made.queue.scrubStorage();
    expect(await second.queue.scrubStorage()).toEqual({ file: made.path, isClean: true });

    expect(count()).toBe(1);
  });

  it("is rewritten by the first idle sweep after a process was killed between the deletes and the rewrite", async () => {
    const made = await erased();
    const after = stores(imageOf(made.path));
    expect(debtsOf(after)).toEqual({ owed: 1, done: 0 });

    expect(await after.queue.deleteExpiredBefore(LONG_AGO)).toBe(0);

    expect(isInMainFile(after.path)).toBe(false);
    expect(debtsOf(after)).toEqual({ owed: 1, done: 1 });
  });

  it("is rewritten after a sweep that finished an erasure", async () => {
    const made = stores(temporarySqlitePath());
    await filled(made, seed);
    const roots = made.connection.database
      .prepare("SELECT execution_id AS id FROM root_execution_queue WHERE owner_id = 'ann'")
      .all();
    for (const { id } of roots)
      await made.leases.markErased({ tenantId: "default", rootExecutionId: String(id) });

    expect(await made.queue.deleteExpiredBefore(LONG_AGO)).toBe(roots.length);

    expect(isInMainFile(made.path)).toBe(false);
    expect(debtsOf(made)).toEqual({ owed: 1, done: 1 });
  });
});

describe("an erasure that finds nothing to erase", () => {
  it("asked again changes no debt, also with a tombstone left of the first", async () => {
    const made = stores(temporarySqlitePath());
    await made.queue.enqueue(
      queuedRoot("keyed", { ownerId: "ann", idempotencyKeyDigest: "digest-1" }),
    );
    expect(await annErased(made)).toMatchObject({ tombstoned: { root_execution_queue: 1 } });
    expect(debtsOf(made)).toEqual({ owed: 1, done: 0 });

    expect(await annErased(made)).toMatchObject({ tombstoned: { root_execution_queue: 1 } });

    expect(debtsOf(made)).toEqual({ owed: 1, done: 0 });
  });

  it("the file is rewritten once for its request, whatever number of stores and tries ask", async () => {
    const made = stores(temporarySqlitePath());
    const count = rewrites();
    const [first, second] = [{ erasure: {} }, { erasure: {} }];

    for (const store of [made.queue, made.leases, made.queue])
      expect(await store.scrubStorage(first)).toEqual({ file: made.path, isClean: true });
    expect(count()).toBe(1);
    await made.queue.scrubStorage(second);

    expect([count(), debtsOf(made)]).toEqual([2, { owed: 0, done: 0 }]);
  });

  it("two requests that complete at the same time cost one rewrite each, not one for every store", async () => {
    const made = stores(temporarySqlitePath());
    const count = rewrites();
    const both = [{ erasure: {} }, { erasure: {} }];

    for (const store of [made.queue, made.leases, made.queue])
      for (const asked of both) await store.scrubStorage(asked);

    expect(count()).toBe(2);
  });

  it("a rewrite that could not be made for it is owed, once, and the next sweep makes it", async () => {
    const made = stores(temporarySqlitePath(), NEVER);
    for (const asked of [{ erasure: {} }, { erasure: {} }])
      expect(await made.queue.scrubStorage(asked)).toMatchObject({ isClean: false });
    expect(debtsOf(made)).toEqual({ owed: 1, done: 0 });

    await stores(made.path).queue.deleteExpiredBefore(LONG_AGO);

    expect(debtsOf(made)).toEqual({ owed: 1, done: 1 });
    expect(await made.queue.scrubStorage()).toEqual({ file: made.path, isClean: true });
  });

  it("handles debtPaid lock timeouts and propagates non-LockTimeout errors from debt checks", async () => {
    const made = await erased();
    const { database } = made.connection;
    let mode: "debtPaid-lock" | "debtPaid-type" | "recorded-type" = "debtPaid-lock";
    let calls = 0;
    const locked = Object.assign(new Error("database is locked"), { errcode: 5 });
    const execSpy = vi.spyOn(database, "exec").mockImplementation((sql: string) => {
      if (sql === "VACUUM" && mode === "recorded-type") throw locked;
    });
    const rewrite = new FileRewrite(
      {
        path: made.path,
        database,
        serve: (work) => {
          calls += 1;
          if (mode === "debtPaid-lock" && calls === 2)
            return Promise.reject(new StoreError.LockTimeout());
          if (mode === "debtPaid-type" && calls === 2)
            return Promise.reject(new TypeError("debtPaid boom"));
          if (mode === "recorded-type" && calls === 2)
            return Promise.reject(new TypeError("recorded boom"));
          return made.connection.serve(work);
        },
      },
      mb(256),
    );
    expect(await rewrite.problem()).toMatch(/lock/i);
    expect(debtsOf(made)).toEqual({ owed: 1, done: 0 });

    calls = 0;
    mode = "debtPaid-type";
    await expect(rewrite.problem()).rejects.toThrow(new TypeError("debtPaid boom"));

    calls = 0;
    mode = "recorded-type";
    const unrecorded = stores(temporarySqlitePath());
    const recExecSpy = vi
      .spyOn(unrecorded.connection.database, "exec")
      .mockImplementation((sql: string) => {
        if (sql === "VACUUM") throw locked;
      });
    let recCalls = 0;
    const recRewrite = new FileRewrite(
      {
        path: unrecorded.path,
        database: unrecorded.connection.database,
        serve: (work) => {
          recCalls += 1;
          if (recCalls === 2) return Promise.reject(new TypeError("recorded boom"));
          return unrecorded.connection.serve(work);
        },
      },
      mb(256),
    );
    await expect(recRewrite.problem({})).rejects.toThrow(new TypeError("recorded boom"));
    recExecSpy.mockRestore();
    execSpy.mockRestore();
  });

  it("one that could not be recorded either is not forgotten: the request waits for the lock once, a sweep makes it", async () => {
    const made = stores(temporarySqlitePath());
    const { database } = made.connection;
    const locked = Object.assign(new Error("database is locked"), { errcode: 5 });
    let isLocked = true;
    let served = 0;
    const exec = vi.fn(() => {
      if (isLocked) throw locked;
    });
    const rewrite = new FileRewrite(
      {
        path: made.path,
        database: { exec, prepare: database.prepare.bind(database) } as never,
        serve: (work) => {
          served += 1;
          // the first of each two groups is the try, the second writes the debt down
          if (isLocked && [2, 5].includes(served))
            return Promise.reject(new StoreError.LockTimeout());
          return made.connection.serve(work);
        },
      },
      mb(256),
    );
    const erasure = {};

    expect(await rewrite.problem(erasure)).toBe(locked.message);
    expect(await rewrite.problem(erasure)).toBe(locked.message);
    expect([served, debtsOf(made)]).toEqual([3, { owed: 0, done: 0 }]);
    expect(await rewrite.problem()).toBe(locked.message);
    expect([served, debtsOf(made)]).toEqual([5, { owed: 0, done: 0 }]);
    isLocked = false;

    expect(await rewrite.problem()).toBeUndefined();
    expect(await rewrite.problem()).toBeUndefined();
    expect(exec).toHaveBeenCalledTimes(4);
  });
});

describe("a sweep's failed rewrite that an erasure's successful one overtakes", () => {
  it("still records the debt, though nothing is unrecorded any more", async () => {
    const made = stores(temporarySqlitePath());
    const { database } = made.connection;
    const locked = Object.assign(new Error("database is locked"), { errcode: 5 });
    let isLocked = true;
    let isRecordable = false;
    const rewrite = new FileRewrite(
      {
        path: made.path,
        database: {
          exec: () => {
            if (isLocked) throw locked;
          },
          prepare: database.prepare.bind(database),
        } as never,
        // the work runs at once, its caller goes on later: what lets another try run in between
        serve: (work) => {
          if (!isRecordable && String(work).includes("oweRewrite"))
            return Promise.reject(new StoreError.LockTimeout());
          return Promise.resolve(work());
        },
      },
      mb(256),
    );
    expect(await rewrite.problem({})).toBe(locked.message);
    expect(debtsOf(made)).toEqual({ owed: 0, done: 0 });
    isRecordable = true;

    const sweep = rewrite.problem();
    isLocked = false;
    const erasure = rewrite.problem({});

    expect(await sweep).toBe(locked.message);
    expect(await erasure).toBeUndefined();
    expect(debtsOf(made)).toEqual({ owed: 1, done: 0 });
  });
});

describe("rows that their retention deleted", () => {
  it("owe no rewrite; an erasure after them asks for it, though it finds none of its rows", async () => {
    const made = stores(temporarySqlitePath());
    await filled(made, seed);
    // ended long ago; each row keeps its length, so none moves
    made.connection.database.exec(
      "UPDATE root_execution_queue SET status = 'failed', ended_at = 1 WHERE owner_id = 'ann'",
    );
    const count = rewrites();

    expect(await made.queue.deleteExpiredBefore(new Date(1000))).toBeGreaterThan(0);
    expect([count(), debtsOf(made)]).toEqual([0, { owed: 0, done: 0 }]);
    expect(isInMainFile(made.path)).toBe(true);

    expect(await annErased(made)).toMatchObject({
      erased: {},
      tombstoned: { root_execution_queue: 0 },
    });
    expect(debtsOf(made)).toEqual({ owed: 0, done: 0 });
    await made.queue.scrubStorage({ erasure: {} });
    expect([count(), isInMainFile(made.path)]).toEqual([1, false]);
  });
});

describe("a file of an earlier build", () => {
  it("is rewritten by the first idle sweep, not at the start, and then no more", async () => {
    const old = await erased(NEVER);
    await old.queue.scrubStorage();
    old.connection.database.exec("DROP TABLE agboss_file_rewrites");
    old.connection.onDestroy();
    const count = rewrites();

    const upgraded = stores(old.path);
    expect([count(), isInMainFile(old.path)]).toEqual([0, true]);
    await upgraded.queue.deleteExpiredBefore(LONG_AGO);
    await upgraded.queue.deleteExpiredBefore(LONG_AGO);

    expect([count(), isInMainFile(old.path)]).toEqual([1, false]);
  });

  it("a new file owes nothing", () => {
    expect(debtsOf(stores(temporarySqlitePath()))).toEqual({ owed: 0, done: 0 });
  });
});

describe("what keeps a file from being rewritten", () => {
  it("another process that holds the write lock: said at once, done by the next scrub", async () => {
    const made = await erased();
    const other = otherOn(made.path);
    other.exec("BEGIN IMMEDIATE");

    expect(await made.queue.scrubStorage()).toEqual({
      file: made.path,
      isClean: false,
      rewriteProblem: "database is locked",
    });
    other.exec("COMMIT");

    // nothing was written since: only the other's lock is gone
    expect(await made.queue.scrubStorage()).toEqual({ file: made.path, isClean: true });
    expect(isInMainFile(made.path)).toBe(false);
  });

  it("a reader holds the log, not the rewrite: the next scrub only empties the log", async () => {
    const made = await erased();
    const reader = otherOn(made.path);
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM root_execution_queue").get();
    const count = rewrites();

    expect(await made.queue.scrubStorage()).toEqual({ file: made.path, isClean: false });
    expect(debtsOf(made)).toEqual({ owed: 1, done: 1 });
    reader.exec("COMMIT");

    expect(await made.queue.scrubStorage()).toEqual({ file: made.path, isClean: true });
    expect([count(), isInMainFile(made.path)]).toEqual([1, false]);
  });

  it.each([
    [NEVER, /^maxErasureRewrite is 0, so it is never rewritten$/u],
    [mb(0.1), /^it has 0\.\d MB, more than maxErasureRewrite: 0\.1 MB$/u],
  ])("a limit of %s bytes: the debt stays, a larger limit pays it", async (limit, problem) => {
    const made = await erased(limit);
    const count = rewrites();

    const { isClean, rewriteProblem } = await made.queue.scrubStorage();

    expect([isClean, count()]).toEqual([false, 0]);
    expect(rewriteProblem).toMatch(problem);
    expect(isInMainFile(made.path)).toBe(true);
    await stores(made.path).queue.scrubStorage();
    expect(isInMainFile(made.path)).toBe(false);
  });

  it("an open transaction of a runOnce: the rewrite waits for its end", async () => {
    const made = await erased();
    const count = rewrites();
    let end = (): void => undefined;
    const held = made.connection.held(() => new Promise<void>((resolve) => (end = resolve)));
    const scrub = made.queue.scrubStorage();
    await new Promise((resolve) => setImmediate(resolve));
    expect(count()).toBe(0);

    end();
    await held;

    expect(await scrub).toEqual({ file: made.path, isClean: true });
    expect(count()).toBe(1);
  });

  it("a full disk: said, and tried again after 10 s, not by every store of the file", async () => {
    const made = await erased();
    const { database } = made.connection;
    let now = 5_000;
    vi.spyOn(systemClock, "monotonicNow").mockImplementation(() => now);
    const full = Object.assign(new Error("database or disk is full"), { errcode: 13 });
    const exec = vi.fn(() => {
      throw full;
    });
    const rewrite = new FileRewrite(
      {
        path: made.path,
        database: { exec, prepare: database.prepare.bind(database) } as never,
        serve: (work) => made.connection.serve(work),
      },
      mb(256),
    );

    expect(await rewrite.problem()).toBe(full.message);
    now = 14_999;
    expect(await rewrite.problem()).toBe(full.message);
    expect(exec).toHaveBeenCalledTimes(1);

    now = 15_000;
    expect(await rewrite.problem()).toBe(full.message);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("a file whose size equals maxErasureRewrite is still rewritten", async () => {
    const made = await erased();
    const pageCount = Number(
      made.connection.database.prepare("PRAGMA page_count").get()?.page_count ?? 0,
    );
    const pageSize = Number(
      made.connection.database.prepare("PRAGMA page_size").get()?.page_size ?? 0,
    );
    const exactBytes = bytes(pageCount * pageSize);
    const exact = stores(made.path, exactBytes);
    const count = rewrites();

    expect(await exact.queue.scrubStorage()).toEqual({ file: made.path, isClean: true });
    expect(count()).toBe(1);
  });

  it("an error that is not SQLite's is not taken for a reason", async () => {
    const made = await erased();
    const broken = new TypeError("broken");
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation((sql) => {
      if (sql === "VACUUM") throw broken;
    });

    await expect(made.queue.scrubStorage()).rejects.toThrow();
  });
});

describe("a database in memory", () => {
  it("has no file to rewrite", async () => {
    const made = stores(":memory:");
    await annErased(made);
    const count = rewrites();

    expect(await made.queue.scrubStorage({ erasure: {} })).toEqual({
      file: ":memory:",
      isClean: true,
    });
    expect(count()).toBe(0);
  });
});

describe("SqliteDriver({ maxErasureRewrite })", () => {
  it("is a setting of the storage only when it is given", () => {
    expect(SqliteDriver({ path: "a.db", maxErasureRewrite: mb(512) }).settings).toEqual({
      kind: "sqlite",
      path: "a.db",
      maxErasureRewrite: 512 * 1024 * 1024,
    });
    expect(SqliteDriver({ path: "a.db" }).settings).toEqual({ kind: "sqlite", path: "a.db" });
  });

  it("below 0 stops the start", () => {
    const start = () => storesOn(temporarySqlitePath(), -1 as never);
    expect(start).toThrow(ConfigError.Option);
    expect(start).toThrow("maxErasureRewrite is below 0 — a size, or 0 for never");
  });
});
