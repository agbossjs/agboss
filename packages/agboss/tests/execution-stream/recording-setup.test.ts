/** #1613: whether an application records its streams, what it reads of a tree to know whose it is, and the sweep of the streams that ended. */
import { describe, expect, it } from "vitest";
import { ResumeReason } from "../../src/core/observability.js";
import { recordsStreams, streamRecordingOf } from "../../src/application/stream-recording-setup.js";
import { StreamRetention } from "../../src/application/retention.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  ExecutionStreamRepository,
  InMemoryExecutionStreamRepository,
} from "../../src/infrastructure/execution-stream.repository.js";
import { SqliteExecutionStreamRepository } from "../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { auditLogExpiry, streamsExpiry } from "../../src/infrastructure/retention-streams.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { capped, deltas, TREE } from "../../src/testing/contracts/execution-stream-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";
import { SqliteDriver } from "../../src/storage/drivers.js";
import { assembledStorageOf, withStorageProviders } from "../../src/storage/storage-assembly.js";
import { DatabaseStorage } from "../../src/storage/storage-decorators.js";
import { asFixture } from "../helpers/as-fixture.js";

type Assembled = Parameters<typeof recordsStreams>[0];
const assembled = (over: Record<string, unknown>) =>
  asFixture<Assembled>({ providers: [], ...over });

@DatabaseStorage({
  name: "own-database-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
})
class OwnDatabaseStorage {}

describe("whether an application records its streams (#1613)", () => {
  it("a database driver that brings a stream store opts the application into nothing", () => {
    const { providers } = withStorageProviders({ storage: OwnDatabaseStorage, providers: [] });
    const storage = assembledStorageOf(OwnDatabaseStorage);

    expect(providers).toContain(SqliteExecutionStreamRepository);
    expect(recordsStreams(assembled({ providers, storage }))).toBe(false);
    expect(
      recordsStreams(assembled({ providers, storage, executionStreamRetention: hours(1) })),
    ).toBe(true);
    class Own extends InMemoryExecutionStreamRepository {}
    expect(recordsStreams(assembled({ providers: [...providers, Own], storage }))).toBe(true);
  });

  it("it does when it sets the retention, or lists a stream store of its own; not with neither, not with other providers", () => {
    class Own extends InMemoryExecutionStreamRepository {}

    expect(recordsStreams(assembled({ executionStreamRetention: hours(1) }))).toBe(true);
    expect(
      recordsStreams(assembled({ executionStreamRetention: StreamRetention.WhenTreeEnds })),
    ).toBe(true);
    expect(recordsStreams(assembled({ providers: [Own] }))).toBe(true);
    expect(recordsStreams(assembled({ providers: [SqliteExecutionStreamRepository] }))).toBe(true);
    expect(
      recordsStreams(
        assembled({
          providers: [
            class Other {
              readonly noop = true;
            },
            { provide: "x", useValue: 1 },
          ],
        }),
      ),
    ).toBe(false);
    expect(recordsStreams(assembled({}))).toBe(false);
    // only a class is a store: something that is no class but has a prototype of one is not
    const lookalike = asFixture<Assembled["providers"][number]>({
      prototype: Object.create(ExecutionStreamRepository.prototype),
    });
    expect(recordsStreams(assembled({ providers: [lookalike] }))).toBe(false);
  });
});

const infrastructureOf = (turn: unknown, owner: unknown) => {
  const database = new InMemoryDatabase();
  return asFixture<Infrastructure>({
    executionStreams: new InMemoryExecutionStreamRepository(database),
    clock: new VirtualClock(),
    records: {
      findByTenantIdAndRunId: () => Promise.resolve(turn),
      threadOwner: () => Promise.resolve(owner),
    },
  });
};

describe("what the recording reads of a tree to know whose it is (#1613)", () => {
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const TREE_OF = { tenantId: "t", rootExecutionId: "r", threadId: "", workflow: "" };

  it("none recorded: no recording", async () => {
    expect(
      await streamRecordingOf(assembled({}), infrastructureOf(undefined, undefined), log),
    ).toBeUndefined();
  });

  it("the thread of the root's record and the owner of that thread; no owner is none", async () => {
    const owned = await streamRecordingOf(
      assembled({ executionStreamRetention: hours(1), maxStreamEventsPerTree: 100 }),
      infrastructureOf({ threadId: "th", workflow: "wf" }, { owner: "u1" }),
      log,
    );
    const ownerless = await streamRecordingOf(
      assembled({ executionStreamRetention: hours(1), maxStreamEventsPerTree: 100 }),
      infrastructureOf({ threadId: "th", workflow: "wf" }, { owner: undefined }),
      log,
    );

    const first = await owned?.recording.recorderOf(TREE_OF);
    first?.record({
      at: "x",
      tenantId: "t",
      rootExecutionId: "r",
      executionId: "r",
      workflow: "wf",
      event: { kind: "execution-resumed", reason: ResumeReason.Answered },
    });
    await first?.flush();
    expect(await owned?.recording.recorderOf({ ...TREE_OF, threadId: "own" })).toBeDefined();
    expect(await ownerless?.recording.recorderOf(TREE_OF)).toBeDefined();
  });

  it("a tree whose record, thread or workflow is not known is refused, each by its own words", async () => {
    const options = { executionStreamRetention: hours(1), maxStreamEventsPerTree: 100 };
    const noRecord = await streamRecordingOf(
      assembled(options),
      infrastructureOf(undefined, { owner: "u" }),
      log,
    );
    const noThread = await streamRecordingOf(
      assembled(options),
      infrastructureOf({ workflow: "wf" }, { owner: "u" }),
      log,
    );
    const noOwnerRow = await streamRecordingOf(
      assembled(options),
      infrastructureOf({ threadId: "th", workflow: "wf" }, undefined),
      log,
    );

    await expect(noRecord?.recording.recorderOf(TREE_OF)).rejects.toThrow(
      "the thread and the workflow of the tree are not known",
    );
    await expect(noThread?.recording.recorderOf({ ...TREE_OF, threadId: "" })).rejects.toThrow(
      "the thread and the workflow of the tree are not known",
    );
    await expect(noOwnerRow?.recording.recorderOf(TREE_OF)).rejects.toThrow(
      "the thread of the tree is not found",
    );
    // a thread without a workflow, or a workflow without a thread, is no identity
    await expect(
      noRecord?.recording.recorderOf({ ...TREE_OF, threadId: "th", workflow: "" }),
    ).rejects.toThrow("the thread and the workflow of the tree are not known");
    // a tree that names its own thread and workflow needs no record of the root
    await expect(
      noRecord?.recording.recorderOf({ ...TREE_OF, threadId: "th", workflow: "wf" }),
    ).resolves.toBeDefined();
  });
});

describe("the sweep of the streams that ended (#1613)", () => {
  it("is due now and removes a stream of an ended tree whose time passed; with no records or no store it removes nothing", async () => {
    const database = new InMemoryDatabase();
    const streams = new InMemoryExecutionStreamRepository(database);
    const clock = new VirtualClock();
    await streams.appendBatch(
      TREE,
      deltas(TREE, 1),
      capped(10, { isTerminal: true, expiresAt: new Date(clock.now().getTime() - 1) }),
    );
    const records = asFixture<NonNullable<Parameters<typeof streamsExpiry>[0]["treeRecords"]>>({
      findByTenantIdAndRunId: () => Promise.resolve({ status: "answered" }),
    });

    const expiry = streamsExpiry({ executionStreams: streams, treeRecords: records });
    const removed = await expiry.remove?.(clock.now());

    expect(expiry.what).toBe("the expired execution streams");
    expect(expiry.retention).toBe(0);
    expect(removed).toBe(1);
    expect(streamsExpiry({ executionStreams: streams }).remove).toBeUndefined();
    expect(streamsExpiry({ treeRecords: records }).remove).toBeUndefined();
  });

  it("auditLogExpiry removes expired rows when both auditLog and treeRecords are present", async () => {
    const calls: Date[] = [];
    const clock = new VirtualClock();
    const auditLog = {
      deleteExpired: (cutoff: Date) => {
        calls.push(cutoff);
        return Promise.resolve(3);
      },
    };
    const treeRecords = { findByTenantIdAndRunId: () => Promise.resolve({ status: "answered" }) };
    const cutoff = clock.now();

    const expiry = auditLogExpiry({
      auditLog,
      treeRecords,
      auditLogRetention: hours(2),
      clock,
    } as never);
    expect(expiry.what).toBe("the audit log's old rows");
    expect(expiry.retention).toBe(hours(2));
    expect(await expiry.remove?.(cutoff)).toBe(3);
    expect(calls).toEqual([cutoff]);

    expect(
      auditLogExpiry({ auditLog, auditLogRetention: hours(2), clock } as never).remove,
    ).toBeUndefined();
    expect(
      auditLogExpiry({ treeRecords, auditLogRetention: hours(2), clock } as never).remove,
    ).toBeUndefined();
  });
});
