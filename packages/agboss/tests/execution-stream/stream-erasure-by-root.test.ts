/**
 * #1613 AC2: a stream row that carries no owner and no thread (the identity of its tree was not known when it was written) is
 * still erased by the owner's and by the thread's erasure: both stores find it through the tree's root, which the execution
 * ids the lease store keeps name with their owner and thread.
 */
import { describe, expect, it } from "vitest";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { claimedInMemoryWithKeys } from "../../src/infrastructure/in-memory-erasure.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionStreamRepository } from "../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { capped, delta } from "../../src/testing/contracts/execution-stream-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const NO_IDENTITY = { tenantId: "t", threadId: "", ownerId: undefined } as const;
const tree = (rootExecutionId: string) => ({ ...NO_IDENTITY, rootExecutionId });
const event = (rootExecutionId: string, text: string) => ({
  ...delta({ ...NO_IDENTITY, rootExecutionId }, text),
  tenantId: "t",
});
const owner: ErasureScope = { kind: ErasureKind.Owner, tenantId: "t", ownerId: "u1" };
const thread: ErasureScope = { kind: ErasureKind.Thread, tenantId: "t", threadId: "th1" };
const KEYS = () => Promise.resolve({ roots: [], threads: [] });

interface World {
  readonly streams: InMemoryExecutionStreamRepository | SqliteExecutionStreamRepository;
  readonly claim: (root: string, ownerId: string, threadId: string) => Promise<void>;
}

function inMemory(): World {
  const database = new InMemoryDatabase();
  return {
    streams: new InMemoryExecutionStreamRepository(database),
    claim: (root, ownerId, threadId) => {
      claimedInMemoryWithKeys(database, { executionId: root, tenantId: "t", ownerId, threadId });
      return Promise.resolve();
    },
  };
}

function sqlite(): World {
  const connection = connectionTo(temporarySqlitePath());
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(new VirtualClock()),
    applicationContextOf({
      name: "stream-erasure",
      version: "1.0.0",
      instanceId: "i-1",
      startedAt: new Date(0),
      profiles: ["test"],
    }),
  );
  return {
    streams: new SqliteExecutionStreamRepository(connection),
    claim: async (root, ownerId, threadId) => {
      await leases.claimExecutionId({ executionId: root, tenantId: "t", ownerId, threadId });
    },
  };
}

describe.each([
  ["in memory", inMemory],
  ["SQLite", sqlite],
])("a stream with no identity of its own, on %s (#1613 AC2)", (_name, make) => {
  it("is erased by its owner's erasure, through its root; another owner's stream stays", async () => {
    const { streams, claim } = make();
    await claim("root-1", "u1", "th1");
    await claim("root-2", "u2", "th2");
    await streams.appendBatch(tree("root-1"), [event("root-1", "a")], capped(100));
    await streams.appendBatch(tree("root-2"), [event("root-2", "b")], capped(100));

    const report = await streams.eraseData({ scope: owner, keys: KEYS });

    expect(report.erased).toEqual({ execution_stream_heads: 1, execution_stream_events: 1 });
    expect(
      (await streams.readAfter({ tenantId: "t", rootExecutionId: "root-1" }, 0, 10))?.events,
    ).toBeUndefined();
    expect(
      (await streams.readAfter({ tenantId: "t", rootExecutionId: "root-2" }, 0, 10))?.events,
    ).toHaveLength(1);
  });

  it("is erased by its thread's erasure, through its root; another thread's stream stays", async () => {
    const { streams, claim } = make();
    await claim("root-1", "u1", "th1");
    await claim("root-2", "u1", "th2");
    await streams.appendBatch(tree("root-1"), [event("root-1", "a")], capped(100));
    await streams.appendBatch(tree("root-2"), [event("root-2", "b")], capped(100));

    const report = await streams.eraseData({ scope: thread, keys: KEYS });

    expect(report.erased).toEqual({ execution_stream_heads: 1, execution_stream_events: 1 });
    expect(
      await streams.readAfter({ tenantId: "t", rootExecutionId: "root-2" }, 0, 10),
    ).toMatchObject({
      lastSequence: 1,
    });
  });
});

describe("the in-memory stream's erasure (#1613 AC2)", () => {
  it("counts every head and every event it erased, and wakes the readers waiting on a tree it erased — not on another", async () => {
    const database = new InMemoryDatabase();
    const streams = new InMemoryExecutionStreamRepository(database);
    const woken: string[] = [];
    await streams.appendBatch(
      tree("r1"),
      [event("r1", "a"), event("r1", "b"), event("r1", "c")],
      capped(100),
    );
    await streams.appendBatch(tree("r2"), [event("r2", "d")], capped(100));
    await streams.appendBatch(
      { ...tree("r3"), tenantId: "other" },
      [event("r3", "e")],
      capped(100),
    );
    for (const root of ["r1", "r2", "r3"])
      await streams.watchTree(
        { tenantId: root === "r3" ? "other" : "t", rootExecutionId: root },
        () => {
          woken.push(root);
        },
      );
    const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "t" };

    const report = await streams.eraseData({ scope: tenant, keys: KEYS });

    expect(report.erased).toEqual({ execution_stream_heads: 2, execution_stream_events: 4 });
    expect(woken.sort()).toEqual(["r1", "r2"]);
    expect(database.executionStreams.size).toBe(1);
  });
});
