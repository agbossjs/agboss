/* eslint-disable @typescript-eslint/unbound-method -- the tests compare the methods of a prototype before and after the gate wraps them, and spy on connection methods */
/** #1356: the outbound call store's rotation row, the child queue's claim marks, the baseline's rollback and the table's indexes. */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { ensureBaselineSchema } from "../../../src/infrastructure/sqlite/sqlite-baseline-schema.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteOutboundCallRepository } from "../../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { storedUnder } from "../../../src/infrastructure/sqlite/sqlite-outbound-call-schema.js";
import type { OutboundCallRecord } from "../../../src/infrastructure/outbound-call-record.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import { businessKeyOf, keyOf } from "../../../src/testing/contracts/fenced-effect-data.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import { intentOf } from "../../../src/testing/contracts/outbound-call-data.js";
import { queuedChild } from "../../../src/testing/contracts/queued-child.js";
import { hours } from "../../../src/units/index.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function stores() {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  const application = applicationContextOf({
    name: "calls-1356",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: clock.now(),
    profiles: ["test"],
  });
  const leases = new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), application);
  const calls = new SqliteOutboundCallRepository(connection, storeClockOf(clock));
  const queue = new SqliteChildExecutionQueueRepository(connection, clock, application);
  const lease = await leases.acquire("default", "execution-1", hours(1));
  if (lease === undefined) throw new Error("the lease is held");
  return { clock, connection, leases, calls, queue, lease };
}

describe("#1356: the outbound call store", () => {
  it("an intent recorded under the digest of a rotated secret is found, not recorded again", async () => {
    const { calls, lease, connection } = await stores();
    const old = effectKeyForTesting(businessKeyOf(lease), { businessKey: "old-digest" });
    expect(await calls.saveIfAbsent(old, intentOf(old))).toBe(true);

    const rotated = effectKeyForTesting(businessKeyOf(lease), {
      businessKey: "new-digest",
      previousBusinessKey: "old-digest",
    });
    expect(await calls.saveIfAbsent(rotated, intentOf(rotated))).toBe(false);
    expect(await calls.saveIfAbsent(old, intentOf(old))).toBe(false);

    expect(connection.database.prepare("SELECT business_key FROM outbound_calls").all()).toEqual([
      { business_key: "old-digest" },
    ]);
  });

  it("a key recorded once is recorded once, and its row says so", async () => {
    const { calls, lease, connection } = await stores();
    const key = keyOf(lease);
    expect(await calls.saveIfAbsent(key, intentOf(key))).toBe(true);
    expect(await calls.saveIfAbsent(key, intentOf(key))).toBe(false);
    expect(connection.database.prepare("SELECT count(*) AS n FROM outbound_calls").get()).toEqual({
      n: 1,
    });
  });

  it("a key stored under the business key its row was written with is read under that one", () => {
    const key = effectKeyForTesting(
      {
        scopeKey: "default:execution-1",
        tenantId: "default",
        leaseExecutionId: "execution-1",
        token: 1,
        idempotencyKey: "execution-1:charge-action:1",
        name: "charge",
      },
      { businessKey: "new" },
    );
    const rowOf = (businessKey: string | undefined) => ({ businessKey }) as OutboundCallRecord;

    expect(storedUnder(key, rowOf(undefined))).toBe(key);
    expect(storedUnder(key, rowOf("new"))).toBe(key);
    const other = storedUnder(key, rowOf("old"));
    expect(other).not.toBe(key);
    expect(other).toMatchObject({
      businessKey: "old",
      scopeKey: key.scopeKey,
      name: "charge",
      token: 1,
    });
    // a key with no business key is read under a row's own
    const plain = effectKeyForTesting(key, { businessKey: undefined });
    expect(storedUnder(plain, rowOf(undefined))).toBe(plain);
    expect(storedUnder(plain, rowOf("old"))).toMatchObject({ businessKey: "old" });
  });

  it("its table keeps one intent per step and per business key, and the indexes the readers use", async () => {
    const { connection } = await stores();
    const names = connection.database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'outbound_calls'",
      )
      .all()
      .map((row) => String(row.name));
    for (const name of [
      "outbound_calls_by_step",
      "outbound_calls_by_business_key",
      "outbound_calls_by_tree",
      "outbound_calls_by_status",
      "outbound_calls_expiry",
    ])
      expect(names).toContain(name);
    const insert = connection.database.prepare(
      "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, record, business_key) VALUES ('s', 'i', 'n', 't', 'r', 'pending', '{}', ?)",
    );
    insert.run(null);
    expect(() => insert.run(null)).toThrow(/UNIQUE/);
    insert.run("b");
    expect(() => insert.run("b")).toThrow(/UNIQUE/);
  });
});

describe("#1356: the child queue", () => {
  it("pings through its connection", async () => {
    const { connection, queue } = await stores();
    const ping = vi.spyOn(connection, "ping");
    await queue.ping();
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it("a child that was never claimed requeues a running row only through a claim time it has", async () => {
    const { connection, queue } = await stores();
    await queue.saveIfAbsent(queuedChild("c-1"));
    connection.database
      .prepare("UPDATE child_execution_queue SET status = ?, claimed_at = 1")
      .run(ExecutionRecordStatus.Running);

    expect(await queue.saveIfAbsent(queuedChild("c-1"))).toBe(false);
    expect(await queue.saveIfAbsent(queuedChild("c-1", { claimedAt: new Date(1) }))).toBe(true);
  });

  it("its operations wait for an open hold of the file, as every gated operation does", async () => {
    const { connection, queue } = await stores();
    let release: () => void = () => undefined;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = connection.held(async () => {
      await open;
    });
    await turn();

    const settled: unknown[] = [];
    const read = queue.findByTenantIdAndExecutionId("default", "c-1").then((child) => {
      settled.push(child);
    });
    await turn();
    await turn();
    expect(settled).toEqual([]);
    release();
    await hold;
    await read;
    expect(settled).toEqual([undefined]);
  });
});

describe("#1356: the baseline schema", () => {
  it("a failure that already ended the transaction is the failure, not a second rollback's", () => {
    const database = new DatabaseSync(":memory:");
    const exec = DatabaseSync.prototype.exec;
    let statements = 0;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      statements += 1;
      if (statements === 2) {
        exec.call(this, "ROLLBACK");
        throw new Error("the schema failed");
      }
      exec.call(this, sql);
    });

    expect(() => {
      ensureBaselineSchema(database);
    }).toThrow("the schema failed");
  });

  it("a failure inside the transaction rolls it back", () => {
    const database = new DatabaseSync(":memory:");
    const exec = DatabaseSync.prototype.exec;
    let statements = 0;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      statements += 1;
      if (statements === 3) throw new Error("the schema failed");
      exec.call(this, sql);
    });

    expect(() => {
      ensureBaselineSchema(database);
    }).toThrow("the schema failed");
    expect(database.isTransaction).toBe(false);
  });
});
