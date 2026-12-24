import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";
import { inTransaction } from "../../src/turns/builds-rows.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { record, WORKFLOW } from "../../src/testing/contracts/execution-record-idle-sweep.cases.js";

/**
 * #1465 the corners of the build store the contract cases do not reach: one write transaction that commits, rolls back
 * and nests, a beat of a build nobody registered, the shape of an execution's record, a rollback to a build that is
 * not there.
 */

const APP = "desk-application";
const registration = (buildId: string) => ({
  application: APP,
  buildId,
  snapshotHash: `snapshot-of-${buildId}`,
  snapshotFormatVersion: 2,
  payload: "{}",
  workflowConfigs: {},
});

function builds() {
  const clock = new VirtualClock();
  return new TurnStoreRecordRepository(createSqliteTurnStore(":memory:", () => clock.now())).builds;
}

function table(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (v INTEGER)");
  return db;
}

const rowsOf = (db: DatabaseSync): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;

describe("#1465 one write transaction", () => {
  it("commits what it wrote and leaves the connection outside a transaction", () => {
    const db = table();

    const result = inTransaction(db, () => {
      expect(db.isTransaction).toBe(true);
      db.exec("INSERT INTO t VALUES (1)");
      return "written";
    });

    expect(result).toBe("written");
    expect(db.isTransaction).toBe(false);
    expect(rowsOf(db)).toBe(1);
  });

  it("rolls back what a failed write began and rethrows the failure itself", () => {
    const db = table();
    const failure = new Error("the write failed");

    expect(() =>
      inTransaction(db, () => {
        db.exec("INSERT INTO t VALUES (1)");
        throw failure;
      }),
    ).toThrow(failure);

    expect(db.isTransaction).toBe(false);
    expect(rowsOf(db)).toBe(0);
  });

  it("does not hide the failure when the write ended the transaction itself", () => {
    const db = table();
    const failure = new Error("the write failed after its own rollback");

    expect(() =>
      inTransaction(db, () => {
        db.exec("ROLLBACK");
        throw failure;
      }),
    ).toThrow(failure);
    expect(db.isTransaction).toBe(false);
  });

  it("joins a transaction already open: no second begin, no commit of its own", () => {
    const db = table();
    db.exec("BEGIN IMMEDIATE");

    const result = inTransaction(db, () => {
      db.exec("INSERT INTO t VALUES (1)");
      return 7;
    });

    expect(result).toBe(7);
    expect(db.isTransaction).toBe(true);
    db.exec("ROLLBACK");
    expect(rowsOf(db)).toBe(0);
  });

  it("leaves the failure of a joined write to the transaction's owner: it does not roll back", () => {
    const db = table();
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO t VALUES (1)");

    expect(() =>
      inTransaction(db, () => {
        throw new Error("joined");
      }),
    ).toThrow("joined");

    expect(db.isTransaction).toBe(true);
    db.exec("COMMIT");
    expect(rowsOf(db)).toBe(1);
  });
});

describe("#1465 what the build store refuses and what it reports", () => {
  it("a beat of a build nobody registered fails, and a registered build beats on afterwards", async () => {
    const store = builds();
    const beat = {
      application: APP,
      instanceId: "pod-1",
      buildId: "build-1",
      snapshotHash: "s",
      at: 1,
    };

    expect(() => store.heartbeatBuild(beat)).toThrow("a build beats only after it registered");

    await store.registerBuild(registration("build-1"));
    await expect(
      store.heartbeatBuild({ ...beat, snapshotHash: "snapshot-of-build-1" }),
    ).resolves.toBe(1);
  });

  it("a rollback to a build that is not there changes nothing and names no build", async () => {
    const store = builds();
    await store.registerBuild(registration("build-1"));
    await store.registerBuild(registration("build-2"));

    await expect(store.activateBuild(APP, "build-3")).resolves.toBeUndefined();

    await expect(store.buildSequenceOf(APP, "build-1")).resolves.toBe(1);
    await expect(store.buildSequenceOf(APP, "build-2")).resolves.toBe(2);
    await expect(store.buildSequenceOf(APP, "build-3")).resolves.toBeUndefined();
    await expect(store.activateBuild(APP, "build-1")).resolves.toMatchObject({
      buildId: "build-1",
      buildSequence: 3,
    });
  });

  it("an execution's record has an unattested reason only when its build was unattested", async () => {
    const store = builds();
    const build = { buildId: "build-1", snapshotHash: "snapshot-of-build-1", buildSequence: 1 };

    await store.stampExecution({
      tenantId: "default",
      rootExecutionId: "run-a",
      application: APP,
      build,
    });
    await store.stampExecution({
      tenantId: "default",
      rootExecutionId: "run-b",
      application: APP,
      build,
      unattestedReason: "a dev build",
    });

    await expect(store.executionBuild("default", "run-a")).resolves.toStrictEqual({
      application: APP,
      started: build,
      latest: build,
    });
    await expect(store.executionBuild("default", "run-b")).resolves.toStrictEqual({
      application: APP,
      started: build,
      latest: build,
      unattestedReason: "a dev build",
    });
  });
});

describe("#1465 the stranded scan", () => {
  it("a page of no items names no next page, whatever is behind it", async () => {
    const clock = new VirtualClock();
    const records = new TurnStoreRecordRepository(
      createSqliteTurnStore(":memory:", () => clock.now()),
    );
    const thread = await records.createThread({ workflow: WORKFLOW, tenantId: "default" });
    await records.append(record(thread, "run-a", ExecutionRecordStatus.Paused));
    await records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: "run-a",
      application: APP,
      build: { buildId: "build-1", snapshotHash: "snap-a", buildSequence: 1 },
    });
    const query = {
      application: APP,
      liveSnapshotHashes: ["snap-b", "snap-c"],
      highestLiveSequence: 5,
    };

    expect(await records.builds.strandedRoots({ ...query, limit: 0 })).toStrictEqual({ items: [] });
    const all = await records.builds.strandedRoots({ ...query, limit: 5 });
    expect(all.items).toHaveLength(1);
    expect(all).not.toHaveProperty("next");
  });
});

describe("#1609 the stamp of an erased tree", () => {
  it("is refused by the store's erased check, named as the stamp's write, and writes nothing", async () => {
    const clock = new VirtualClock();
    const asked: { tree: unknown; writer: string }[] = [];
    const store = createSqliteTurnStore(
      ":memory:",
      () => clock.now(),
      undefined,
      undefined,
      (tree, writer) => {
        asked.push({ tree, writer });
        throw new Error(`${writer} refused`);
      },
    );
    const stamp = {
      tenantId: "default",
      rootExecutionId: "r-erased",
      application: APP,
      build: { buildId: "b-1", snapshotHash: "s-1", buildSequence: 1 },
    };

    await expect(store.stampExecution(stamp)).rejects.toThrow("stampExecution refused");

    expect(asked).toEqual([{ tree: stamp, writer: "stampExecution" }]);
    expect(await store.executionBuild("default", "r-erased")).toBeUndefined();
  });
});

describe("#1689 the build identities whose root has no record", () => {
  it("come in pages by tenant and root, of the application asked alone, each once; a page looks at no more than its limit, found or not", async () => {
    const clock = new VirtualClock();
    const records = new TurnStoreRecordRepository(
      createSqliteTurnStore(":memory:", () => clock.now()),
    );
    const store = records.builds;
    const build = { buildId: "build-1", snapshotHash: "s", buildSequence: 1 };
    const stamp = (tenantId: string, rootExecutionId: string, application = APP) =>
      store.stampExecution({ tenantId, rootExecutionId, application, build });
    await stamp("t-b", "r-1");
    await stamp("t-a", "r-2");
    await stamp("t-a", "r-1");
    await stamp("t-a", "r-3", "another application");
    await stamp("t-c", "r-9");
    const kept = record("thread-1", "has-a-record", ExecutionRecordStatus.Answered);
    await records.createThread({
      ...{ workflow: WORKFLOW, tenantId: "default", threadId: "thread-1" },
    });
    await records.append(kept);
    await stamp("default", "has-a-record");

    const pages: string[][] = [];
    let after: string | undefined;
    do {
      const page = await store.unrecordedBuilds?.({ application: APP, limit: 2, after });
      pages.push((page?.items ?? []).map((one) => `${one.tenantId}/${one.rootExecutionId}`));
      after = page?.next;
    } while (after !== undefined);

    // in order: default/has-a-record, t-a/r-1 | t-a/r-2, t-a/r-3 of another application | t-b/r-1, t-c/r-9 | the end
    expect(pages).toEqual([["t-a/r-1"], ["t-a/r-2"], ["t-b/r-1", "t-c/r-9"], []]);
  });
});
