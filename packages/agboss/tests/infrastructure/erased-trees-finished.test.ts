/**
 * The sweeps of the root queue and the streams finish an erasure that did not reach their rows: the contract's cases on the
 * core's stores, in memory and on SQLite; a store whose sweep does not fails them. On SQLite more rows than one batch, and what
 * the process is told.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { ErasureContractTarget } from "../../src/testing/contracts/erasure-data.js";
import {
  erasedTreesFinishedCases,
  erasedTreesFinishedContract,
} from "../../src/testing/contracts/erased-trees-finished.contract.js";
import { MARKED_BATCH } from "../../src/infrastructure/sqlite/sqlite-erase-marked.js";
import { streamDelta } from "../../src/testing/contracts/execution-stream-data.js";
import { inWorld } from "../../src/testing/contracts/erasure-world.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { instanceContextOf } from "../../src/testing/contracts/instance-context.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** The in-memory stores over one database, each entry of its maps a raw row. */
const inMemoryTarget: ErasureContractTarget = {
  name: "in-memory",
  world: ({ clock, storeClock, application }) => {
    const database = new InMemoryDatabase();
    return {
      stores: {
        leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
        rootQueue: new InMemoryRootExecutionQueueRepository(
          storeClockOf(clock),
          application,
          database,
        ),
        executionStreams: new InMemoryExecutionStreamRepository(database),
      },
      rawRows: () =>
        Promise.resolve(
          Object.entries({ roots: database.rootQueue, streams: database.executionStreams }).flatMap(
            ([collection, rows]) =>
              [...rows.values()].map((row) => ({
                collection,
                cells: { row: JSON.stringify(row) },
              })),
          ),
        ),
    };
  },
};

let warned: unknown[][];
beforeEach(() => {
  warned = [];
  vi.spyOn(process, "emitWarning").mockImplementation((...told: unknown[]) => {
    warned.push(told);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

erasedTreesFinishedContract(inMemoryTarget);
erasedTreesFinishedContract(sqliteErasureTarget());

const LONG_AGO = new Date(0);
const warningOf = (what: string) => [
  `${what} belonged to erased trees and were erased now: their erasure had not removed them (an instance of an older version ran it, or it is still running)`,
  { code: "AGBOSS_ERASURE_FINISHED" },
];

describe.each([
  ["in-memory", () => inMemoryTarget],
  ["SQLite", sqliteErasureTarget],
] as const)("what the sweeps finish (%s)", (_name, targetOf) => {
  it("more rows than one batch takes, and the process is told once: how many and the table, not whose", async () => {
    const count = MARKED_BATCH + 1;
    await inWorld(targetOf(), async ({ world: { stores } }) => {
      const { leases, rootQueue, executionStreams } = stores;
      if (rootQueue === undefined || executionStreams === undefined) throw new Error("no stores");
      for (let index = 0; index < count; index += 1) {
        const rootExecutionId = `root-${String(index)}`;
        const tree = { tenantId: "default", rootExecutionId };
        // both kinds pass a batch: a row with a business key and one without for each tree
        await rootQueue.enqueue(queuedRoot(rootExecutionId, { threadId: rootExecutionId }));
        await rootQueue.enqueue(
          queuedRoot(`keyed-${String(index)}`, {
            threadId: `keyed-${String(index)}`,
            idempotencyKeyDigest: `digest-${String(index)}`,
            fingerprint: "f",
            idempotencyExpiresAt: null,
          }),
        );
        await executionStreams.appendBatch(
          { ...tree, threadId: rootExecutionId },
          [streamDelta(tree, "text")],
          { maxEventsPerTree: 10 },
        );
        await leases.markErased(tree);
        await leases.markErased({ tenantId: "default", rootExecutionId: `keyed-${String(index)}` });
      }

      expect(await rootQueue.deleteExpiredBefore(LONG_AGO)).toBe(2 * count);
      expect(await executionStreams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(
        count,
      );
      expect(warned).toEqual([
        warningOf(`${String(2 * count)} rows of root_execution_queue`),
        warningOf(`${String(count)} streams of execution_stream_heads`),
      ]);

      // nothing left, nothing said
      expect(await rootQueue.deleteExpiredBefore(LONG_AGO)).toBe(0);
      expect(await executionStreams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(0);
      expect(warned).toHaveLength(2);
    });
  });
});

describe("the write-ahead log of a sweep that met a reader (SQLite)", () => {
  const NEEDLE = "NEEDLE-9731";
  const ERASES_AND_WAITS = `
    const { DatabaseSync } = require("node:sqlite");
    const [writer, reader] = [new DatabaseSync(process.argv[1]), new DatabaseSync(process.argv[1])];
    writer.exec("PRAGMA secure_delete = ON; UPDATE root_execution_queue SET payload = '${NEEDLE}'");
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM root_execution_queue").get();
    writer.exec("DELETE FROM root_execution_queue; PRAGMA wal_checkpoint(TRUNCATE)");
    process.stdout.write("erased");
    setInterval(() => reader, 1000);`;
  const isInLog = (path: string): boolean => readFileSync(`${path}-wal`).includes(NEEDLE);

  const storesOn = (path: string) => {
    const connection = connectionTo(path);
    const { clock, storeClock, application } = instanceContextOf(new VirtualClock(), "instance-1");
    return {
      connection,
      queue: new SqliteRootExecutionQueueRepository(connection, storeClockOf(clock), application),
      leases: new SqliteExecutionLeaseRepository(connection, storeClock, application),
    };
  };

  /** Another process's connection in the middle of a read: no log can be emptied while it is there. */
  const readerOf = (path: string): DatabaseSync => {
    const reader = new DatabaseSync(path);
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM root_execution_queue").get();
    return reader;
  };

  /** A sweep that erased the needle's row under a reader. */
  const sweptUnderReader = async () => {
    const path = temporarySqlitePath();
    const { connection, queue, leases } = storesOn(path);
    await queue.enqueue(queuedRoot("root-1", { payload: NEEDLE }));
    await leases.markErased({ tenantId: "default", rootExecutionId: "root-1" });
    const reader = readerOf(path);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(1);
    expect(isInLog(path)).toBe(true);
    return { path, connection, queue, reader };
  };

  /** Another process erases the needle under its own reader and is killed: neither closes, so nothing empties the log. */
  const killedAfterErasure = async (): Promise<string> => {
    const path = temporarySqlitePath();
    const { connection, queue } = storesOn(path);
    await queue.enqueue(queuedRoot("root-1"));
    connection.onDestroy();
    const child = spawn(process.execPath, ["--no-warnings", "-e", ERASES_AND_WAITS, path], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    await once(child.stdout, "data");
    const ended = once(child, "exit");
    child.kill("SIGKILL");
    await ended;
    expect(isInLog(path)).toBe(true);
    return path;
  };

  it("is cleared by the next sweep, though that one finds nothing to erase", async () => {
    const { path, connection, queue, reader } = await sweptUnderReader();
    reader.close();

    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);

    expect(isInLog(path)).toBe(false);
    connection.onDestroy();
  });

  it("is cleared by the next start when the process was killed before that", async () => {
    const path = await killedAfterErasure();

    const { connection } = storesOn(path);

    expect(isInLog(path)).toBe(false);
    connection.onDestroy();
  });

  it("holds no start up: under a reader it opens, and its first sweep clears the log", async () => {
    const path = await killedAfterErasure();
    const reader = readerOf(path);

    const { connection, queue } = storesOn(path);

    expect(isInLog(path)).toBe(true);
    reader.close();
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);
    expect(isInLog(path)).toBe(false);
    connection.onDestroy();
  });
});

describe("the readers of a stream the sweep erases", () => {
  it("in memory are woken, as by an erasure: their next read is refused", async () => {
    await inWorld(inMemoryTarget, async ({ world: { stores } }) => {
      const { leases, executionStreams } = stores;
      if (executionStreams?.watchTree === undefined) throw new Error("no watch");
      const tree = { tenantId: "default", rootExecutionId: "root-1" };
      await executionStreams.appendBatch({ ...tree, threadId: "t" }, [streamDelta(tree, "text")], {
        maxEventsPerTree: 10,
      });
      const wake = vi.fn();
      const watch = await executionStreams.watchTree(tree, wake);
      await leases.markErased(tree);
      wake.mockClear();

      await executionStreams.deleteExpired(LONG_AGO, () => Promise.resolve(false));

      expect(wake).toHaveBeenCalledTimes(1);
      await watch.close();
    });
  });
});

describe("stores broken on purpose", () => {
  /** What each case of `target` ends with. */
  const outcomesOf = async (target: ErasureContractTarget): Promise<readonly string[]> => {
    const outcomes: string[] = [];
    for (const one of erasedTreesFinishedCases(target)) {
      let outcome = "passed";
      await one
        .run((reason) => {
          outcome = `skipped: ${reason}`;
        })
        .catch((error: unknown) => {
          outcome = String((error as Error).message.split(":")[0]);
        });
      outcomes.push(outcome);
    }
    return outcomes;
  };

  it("fail when their fences are not the ones the sweep reads", async () => {
    const apart: ErasureContractTarget = {
      name: "fences apart",
      world: async (context) => {
        const [world, other] = [await inMemoryTarget.world(context), new InMemoryDatabase()];
        const { storeClock, application } = context;
        const leases = new InMemoryExecutionLeaseRepository(storeClock, application, other);
        return { ...world, stores: { ...world.stores, leases } };
      },
    };

    expect(await outcomesOf(apart)).toEqual([
      "the rows it erased are counted",
      "one stream is counted",
    ]);
  });

  it("without a store show its case as skipped, by the store's name", async () => {
    const leasesOnly: ErasureContractTarget = {
      name: "leases only",
      world: async (context) => {
        const world = await inMemoryTarget.world(context);
        return { ...world, stores: { leases: world.stores.leases } };
      },
    };

    expect(await outcomesOf(leasesOnly)).toEqual([
      "skipped: the erasure target's world has no rootQueue",
      "skipped: the erasure target's world has no executionStreams",
    ]);
  });
});
