/**
 * #1465 payment-grade: the build store on SQLite under several processes. Another process's `BEGIN IMMEDIATE` makes a
 * build call wait — asynchronously, with the store's own lock-wait policy (`whileBusy`) — and never surfaces
 * `database is locked`; every call then runs once. Two spellings of the file's path give connections that share no
 * mutex, as two processes share none.
 */
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { BuildRegistration } from "../../src/turns/index.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const APP = "locked-application";

const registration = (buildId: string): BuildRegistration => ({
  application: APP,
  buildId,
  snapshotHash: `hash-${buildId}`,
  snapshotFormatVersion: 2,
  payload: "{}",
  workflowConfigs: {},
});

/** `count` instances on one file, each through a path of its own. */
function instancesOn(count: number) {
  const path = temporarySqlitePath();
  const folder = dirname(path);
  return Array.from({ length: count }, (_, index) => {
    const alias = join(folder, `alias-${String(index)}`);
    symlinkSync(folder, alias);
    const connection = connectionTo(join(alias, "application.sqlite"));
    const clock = new VirtualClock();
    const context = applicationContextOf({
      name: APP,
      version: "1.0.0",
      instanceId: `pod-${String(index)}`,
      startedAt: clock.now(),
      profiles: ["test"],
    });
    return {
      connection,
      records: new SqliteExecutionRecordRepository(connection, clock, context, randomIdGenerator),
    };
  });
}

const pause = (length: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, length));

describe("#1465 the build store waits for another process's lock", () => {
  it("every write waits through a held BEGIN IMMEDIATE and then runs once, none answers `database is locked`", async () => {
    const [holder, waiter] = instancesOn(2);
    if (holder === undefined || waiter === undefined) throw new Error("two instances");
    const { builds } = waiter.records;
    const whileHeld = async (calls: readonly Promise<unknown>[]): Promise<unknown[]> => {
      const settled = calls.map((call) =>
        call.then(
          () => undefined,
          (error: unknown) => error,
        ),
      );
      await pause(80);
      holder.connection.database.exec("COMMIT");
      return Promise.all(settled);
    };

    holder.connection.database.exec("BEGIN IMMEDIATE");
    const registered = await whileHeld([builds.registerBuild(registration("b-1"))]);
    holder.connection.database.exec("BEGIN IMMEDIATE");
    const others = await whileHeld([
      builds.heartbeatBuild({
        application: APP,
        instanceId: "pod-1",
        buildId: "b-1",
        snapshotHash: "hash-b-1",
        at: 1,
      }),
      builds.activateBuild(APP, "b-1"),
      builds.stampExecution({
        tenantId: "default",
        rootExecutionId: "run-1",
        application: APP,
        build: { buildId: "b-1", snapshotHash: "hash-b-1", buildSequence: 1 },
      }),
      builds.retireInstance(APP, "pod-1"),
      builds.sweepSnapshots(APP, 0),
      builds.ensureSnapshot(registration("b-1")),
    ]);

    expect([...registered, ...others]).toEqual(Array.from({ length: 7 }, () => undefined));
    expect((await builds.listBuilds(APP)).map((one) => one.buildId)).toEqual(["b-1"]);
  });

  it("#1615: a stamp that met the lock waits, though another call of its instance wrote before the refusal was looked at", async () => {
    const [holder, waiter] = instancesOn(2);
    if (holder === undefined || waiter === undefined) throw new Error("two instances");
    const { builds } = waiter.records;
    holder.connection.database.exec("BEGIN IMMEDIATE");
    const stamped = builds.stampExecution({
      tenantId: "default",
      rootExecutionId: "run-1",
      application: APP,
      build: { buildId: "b-1", snapshotHash: "hash-b-1", buildSequence: 1 },
    });
    holder.connection.database.exec("COMMIT");
    const other = builds.registerBuild(registration("b-1"));

    await expect(stamped).resolves.toMatchObject({ isStamped: true });
    await other;
    expect(await builds.executionBuild("default", "run-1")).toMatchObject({
      latest: { buildId: "b-1" },
    });
  });

  it("#1615: a stamp that met the lock waits for a hold its instance opened before the refusal was looked at", async () => {
    const [holder, waiter] = instancesOn(2);
    if (holder === undefined || waiter === undefined) throw new Error("two instances");
    holder.connection.database.exec("BEGIN IMMEDIATE");
    const stamped = waiter.records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: "run-1",
      application: APP,
      build: { buildId: "b-1", snapshotHash: "hash-b-1", buildSequence: 1 },
    });
    holder.connection.database.exec("COMMIT");
    const held = waiter.connection.held(() => pause(20));

    await expect(stamped).resolves.toMatchObject({ isStamped: true });
    await held;
  });

  it("reads wait as well", async () => {
    const [holder, waiter] = instancesOn(2);
    if (holder === undefined || waiter === undefined) throw new Error("two instances");
    await waiter.records.builds.registerBuild(registration("b-1"));
    holder.connection.database.exec("BEGIN IMMEDIATE");

    const read = waiter.records.builds.listBuilds(APP);
    await pause(30);
    holder.connection.database.exec("COMMIT");

    expect((await read).map((one) => one.buildSequence)).toEqual([1]);
  });

  it("eight instances registering at once all succeed: the same build keeps one rank, each other build its own", async () => {
    const pods = instancesOn(8);

    const registered = await Promise.all(
      pods.map((pod, index) =>
        pod.records.builds.registerBuild(registration(index < 4 ? "same" : `b-${String(index)}`)),
      ),
    );

    const ranks = registered.map((one) => one.buildSequence);
    expect(new Set(ranks.slice(0, 4)).size).toBe(1);
    expect(new Set(ranks).size).toBe(5);
    expect(Math.max(...ranks)).toBe(5);
  });
});
