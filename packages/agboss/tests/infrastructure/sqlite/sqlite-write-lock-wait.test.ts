/**
 * Every write of a SQLite store on a file other processes share waits for the lock (`SqliteConnection.serve`,
 * `whileBusy`): another process's `BEGIN IMMEDIATE` makes the call wait asynchronously and then run once, or — held
 * past the deadline — fail with `StoreError.LockTimeout`; it never answers `database is locked`. The holder here is a
 * second connection of its own to the file, as another process is.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deletedScope, writeScope } from "../../../src/rag/sqlite-fts-write.js";
import { openSchema } from "../../../src/rag/sqlite-fts-schema.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record-status.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { ActorKeyring } from "../../../src/infrastructure/actor-keys.js";
import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { SqliteExecutionRecordRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { answerOf } from "../../../src/testing/contracts/pause-answer-data.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { usd } from "../../../src/units/index.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const KEYRING = new ActorKeyring({ key: "write-lock-wait-key" });

const turn = (threadId: string, status: "running" | "answered" = "running") => ({
  runId: "run-1",
  threadId,
  tenantId: "t",
  workflow: "wf",
  task: "do",
  replyWith: "r",
  status,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0.25),
  promptVersion: "v1",
  modelVersion: "m",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

const outcome = {
  replyWith: "done",
  status: "answered" as const,
  stopReason: "end",
  route: [],
  steps: [],
  costUsd: usd(0.5),
};

/** A store on a new file, a thread and a running Turn in it, and a holder: a connection of its own to the file. */
async function fixture() {
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const records = new SqliteExecutionRecordRepository(
    connection,
    new VirtualClock(),
    applicationOn(path),
    randomIdGenerator,
  );
  records.bindActorKeyring(KEYRING);
  const thread = await records.createThread({ workflow: "wf", tenantId: "t", ownerId: "owner-1" });
  const running = await records.append(turn(thread));
  const holder = new DatabaseSync(path);
  holder.exec("PRAGMA busy_timeout = 0");
  return { path, connection, records, thread, running, holder };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const holders: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const holder of holders.splice(0)) {
    if (holder.isOpen) {
      if (holder.isTransaction) holder.exec("ROLLBACK");
      holder.close();
    }
  }
});

const pause = (length: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, length));

/** The calls of the Turn store's own writes (each one `BEGIN IMMEDIATE` of its own, or one write statement). */
const CALLS: readonly [string, (given: Fixture) => Promise<unknown>][] = [
  ["createThread", ({ records }) => records.createThread({ workflow: "wf", tenantId: "t" })],
  [
    "createThread (for a tree, its erased mark read first)",
    ({ records }) =>
      records.createThread({ workflow: "wf", tenantId: "t", rootExecutionId: "run-2" }),
  ],
  ["append", ({ records, thread }) => records.append(turn(thread))],
  [
    "append (its thread checked first)",
    ({ records, thread }) => records.append(turn(thread), undefined, { ownerId: "owner-1" }),
  ],
  [
    "appendIfRunAbsent",
    ({ records, thread }) => records.appendIfRunAbsent({ ...turn(thread), runId: "run-2" }),
  ],
  ["complete", ({ records, running }) => records.complete(running.id, outcome)],
  [
    "completeIfStatus",
    ({ records, running }) =>
      records.completeIfStatus(running.id, ExecutionRecordStatus.Running, outcome),
  ],
  [
    "completeUnlessInterrupted",
    ({ records, running }) => records.completeUnlessInterrupted(running.id, outcome),
  ],
  ["completeUnderLease", ({ records, running }) => records.completeUnderLease(running.id, outcome)],
  [
    "registerBuild",
    ({ records }) =>
      records.builds.registerBuild({
        application: "app",
        buildId: "b",
        snapshotHash: "h",
        snapshotFormatVersion: 2,
        payload: "{}",
        workflowConfigs: { wf: { version: "1", configHash: "h" } },
      }),
  ],
  [
    "addSummary",
    ({ records, thread, running }) =>
      records.addSummary({
        tenantId: "t",
        threadId: thread,
        workflow: "wf",
        memory: "k",
        fromTurnId: running.id,
        toTurnId: running.id,
        turns: 1,
        text: "s",
        costUsd: usd(0.1),
      }),
  ],
  [
    "deleteIdleThreads",
    ({ records }) =>
      records.deleteIdleThreads(new Map([["wf", new Date("2100-01-01T00:00:00Z")]]), () =>
        Promise.resolve(true),
      ),
  ],
  [
    "savePauseAnswer",
    ({ records }) => records.savePauseAnswer("t", "run-1", answerOf("emp-7", true, "k1")),
  ],
  [
    "markPauseAnswerNotTaken",
    ({ records }) => records.markPauseAnswerNotTaken("t", "run-1", answerOf("emp-7", true, "k2")),
  ],
  ["forgetStatusHistory", ({ records, thread }) => records.forgetStatusHistory("t", thread)],
  [
    "eraseData (owner)",
    ({ records }) =>
      records.eraseData({
        scope: { kind: ErasureKind.Owner, tenantId: "t", ownerId: "owner-1" },
        keys: () => Promise.resolve({ roots: [], threads: [] }),
      }),
  ],
  [
    "eraseData (tenant)",
    ({ records }) =>
      records.eraseData({
        scope: { kind: ErasureKind.Tenant, tenantId: "t" },
        keys: () => Promise.resolve({ roots: [], threads: [] }),
      }),
  ],
  [
    "anonymiseActor",
    ({ records }) =>
      records.anonymiseActor({
        tenantId: "t",
        actorId: "emp-7",
        keyring: KEYRING,
        rewrite: KEYRING.rewritesOf("t", "emp-7", {
          pseudonym: KEYRING.pseudonymOf("t", "emp-7"),
          anonymiseOrgId: false,
        })[0],
      }),
  ],
  ["scrubStorage", ({ records }) => records.scrubStorage()],
];

describe("every write of the Turn store waits for another process's lock", () => {
  it.each(CALLS)("%s waits through a held BEGIN IMMEDIATE and then runs", async (_name, call) => {
    const given = await fixture();
    holders.push(given.holder);
    given.holder.exec("BEGIN IMMEDIATE");

    const settled = (async () => call(given))().then(
      () => undefined,
      (error: unknown) => error,
    );
    await pause(60);
    given.holder.exec("COMMIT");

    expect(await settled).toBeUndefined();
  });

  it.each(CALLS.filter(([name]) => name !== "scrubStorage"))(
    "%s held past the deadline is StoreError.LockTimeout, never `database is locked`",
    async (_name, call) => {
      const given = await fixture();
      holders.push(given.holder);
      given.holder.exec("BEGIN IMMEDIATE");
      // every look at the clock is an hour later than the one before: the deadline has passed at the first retry
      let looks = 0;
      vi.spyOn(systemClock, "monotonicNow").mockImplementation(() => (looks += 3_600_000));

      const failed = await (async () => call(given))().then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failed).toBeInstanceOf(StoreError.LockTimeout);
    },
  );

  it("a call that waited runs once: the rows of one eraseData are removed once and the thread is gone", async () => {
    const given = await fixture();
    holders.push(given.holder);
    given.holder.exec("BEGIN IMMEDIATE");

    const erased = given.records.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "t", ownerId: "owner-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    await pause(60);
    given.holder.exec("COMMIT");

    const report = await erased;
    expect(report.erased.threads).toBe(1);
    expect(await given.records.hasThread("wf", "t", given.thread)).toBe(false);
  });
});

describe("the knowledge base's index file waits for another process's lock the same way", () => {
  /** An index file with its schema, and a holder of its own. */
  function index() {
    const folder = mkdtempSync(join(tmpdir(), "agboss-fts-lock-"));
    const path = join(folder, "index.sqlite");
    const own = new DatabaseSync(path);
    openSchema(own);
    const holder = new DatabaseSync(path);
    holder.exec("PRAGMA busy_timeout = 0");
    holders.push(holder, own);
    const cleanup = (): void => {
      rmSync(folder, { recursive: true, force: true });
    };
    return { path, own, holder, cleanup };
  }
  const change = {
    scopeId: "s",
    put: [{ source: "a.md", hash: "h", chunks: () => ["text"] }],
    remove: [],
  };

  it("a write waits through a held BEGIN IMMEDIATE and then runs once", async () => {
    const { path, own, holder, cleanup } = index();
    holder.exec("BEGIN IMMEDIATE");

    const written = writeScope(path, new AbortController().signal, change).then(
      () => undefined,
      (error: unknown) => error,
    );
    await pause(60);
    holder.exec("COMMIT");

    expect(await written).toBeUndefined();
    expect(own.prepare("SELECT COUNT(*) AS n FROM chunks").get()).toEqual({ n: 1 });
    cleanup();
  });

  it("a write held past the deadline is StoreError.LockTimeout", async () => {
    const { path, holder, cleanup } = index();
    holder.exec("BEGIN IMMEDIATE");
    let looks = 0;
    vi.spyOn(systemClock, "monotonicNow").mockImplementation(() => (looks += 3_600_000));

    const failed = await writeScope(path, new AbortController().signal, change).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failed).toBeInstanceOf(StoreError.LockTimeout);
    cleanup();
  });

  it("a scope's deletion held past the open's wait is StoreError.LockTimeout, not `database is locked`", () => {
    const { own, holder, cleanup } = index();
    own.exec("PRAGMA busy_timeout = 0");
    holder.exec("BEGIN IMMEDIATE");

    expect(() => deletedScope(own, { tenantId: "t", scopeId: "s" })).toThrow(
      StoreError.LockTimeout,
    );
    cleanup();
  });
});
