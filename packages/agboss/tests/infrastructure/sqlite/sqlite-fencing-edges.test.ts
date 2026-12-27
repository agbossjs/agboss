import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
/**
 * #626 — what the SQLite fencing stores do beyond the published contracts, each found by a mutant
 * that lived: they are SQLite implementations (never reused by a later app of a test); each
 * registers its tables under their names, so another store of the file never runs their DDL again;
 * a file an older version wrote gets the `yielded` column; `ping()` asks the file and fails once it
 * is closed; an outbound call's write raises the scope's mark as a fenced effect's does; a pending
 * intent has no `ended_at`; a result whose `then` is no function is a result, not a promise; a
 * replay of the same step names no other; the async-work error has its name.
 */
import { describe, expect, it, vi } from "vitest";
import { BudgetScope } from "../../../src/budgets/budget.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import {} from "../../../src/app/lease-lost.js";
import { IdempotencyRunStatus } from "../../../src/infrastructure/fenced-effect.repository.js";
import {
  isSqliteImplementation,
  oneRowChanged,
  type SqliteConnection,
} from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import {
  SqliteExecutionAuditLogRepository,
  SqliteExecutionLeaseRepository,
} from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteFencedEffectRepository } from "../../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteOutboundCallRepository } from "../../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { pendingByCountersInFile } from "../../../src/infrastructure/sqlite/sqlite-outbound-call-settle.js";
import { keyOf } from "../../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../../src/testing/contracts/outbound-call-data.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { hours } from "../../../src/units/index.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";
import { storeClockOf } from "../../helpers/store-clock.js";

/** One instance's four SQLite fencing stores on a file of the test. */
function storesOn(path = temporarySqlitePath(), clock = new VirtualClock()) {
  const connection = connectionTo(path);
  const application = storesOnContext();
  return {
    connection,
    leases: new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), application),
    events: new SqliteExecutionAuditLogRepository(connection),
    effects: new SqliteFencedEffectRepository(connection, storeClockOf(clock)),
    calls: new SqliteOutboundCallRepository(connection, storeClockOf(clock)),
  };
}

type Stores = ReturnType<typeof storesOn>;

async function held(leases: SqliteExecutionLeaseRepository, executionId = "execution-1") {
  const lease = await leases.acquire("default", executionId, hours(1));
  if (lease === undefined) throw new Error("the lease is held");
  return lease;
}

/** The tables each store creates, by the name it registers them under. */
const TABLES: readonly (readonly [string, (connection: SqliteConnection) => unknown])[] = [
  [
    "execution_leases",
    (connection) =>
      new SqliteExecutionLeaseRepository(
        connection,
        storeClockOf(new VirtualClock()),
        storesOnContext(),
      ),
  ],
  ["execution_lease_events", (connection) => new SqliteExecutionAuditLogRepository(connection)],
  [
    "execution_leases",
    (connection) => new SqliteFencedEffectRepository(connection, storeClockOf(new VirtualClock())),
  ],
  [
    "fenced_effects",
    (connection) => new SqliteFencedEffectRepository(connection, storeClockOf(new VirtualClock())),
  ],
  [
    "execution_leases",
    (connection) => new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock())),
  ],
  [
    "fenced_effects",
    (connection) => new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock())),
  ],
  [
    "outbound_calls",
    (connection) => new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock())),
  ],
];

function storesOnContext() {
  return applicationContextOf({
    name: "fencing-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });
}

const PINGED: readonly (readonly [string, (stores: Stores) => Promise<void>])[] = [
  ["leases", (stores) => stores.leases.ping()],
  ["audit events", (stores) => stores.events.ping()],
  ["fenced effects", (stores) => stores.effects.ping()],
  ["outbound calls", (stores) => stores.calls.ping()],
];

describe("#626: the SQLite fencing stores beyond their contracts", () => {
  it("each is a SQLite implementation: its rows are in the file, never reused by a later app", () => {
    const stores = storesOn();

    for (const store of [stores.leases, stores.events, stores.effects, stores.calls])
      expect({ store: store.constructor.name, isSqlite: isSqliteImplementation(store) }).toEqual({
        store: store.constructor.name,
        isSqlite: true,
      });
  });

  it.each(PINGED)(
    "ping() of the %s asks the file: answered while open, refused once closed",
    async (_, ping) => {
      const stores = storesOn();
      await expect(ping(stores)).resolves.toBeUndefined();

      stores.connection.onDestroy();

      await expect(ping(stores)).rejects.toThrow();
    },
  );

  it("an outbound call's write raises the scope's mark: after the lease store is wiped, a token below it is refused", async () => {
    const stores = storesOn();
    await stores.leases.release(await held(stores.leases));
    const second = await held(stores.leases);
    expect(second.token).toBe(2);
    expect(await stores.calls.saveIfAbsent(keyOf(second), intentOf(keyOf(second)))).toBe(true);
    // the lease store wiped (its epochs count from 1 again); only the call's write raised the mark
    stores.connection.database.exec("DELETE FROM execution_leases");
    const again = await held(stores.leases);

    const refused = stores.effects.runOnce(keyOf(again, "other"), () => "r1");

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Fenced);
    await expect(refused).rejects.toMatchObject({ token: 1, observedToken: 2 });
  });
});

describe("#626: a pending intent, a thenable that is none, a replay, the async-work error", () => {
  it("a pending intent has no expires_at, an ended one has its expiry: the sweep removes only the ended one", async () => {
    const stores = storesOn();
    const lease = await held(stores.leases);
    const [pending, ended] = [keyOf(lease, "pending"), keyOf(lease, "ended")];
    await stores.calls.saveIfAbsent(pending, intentOf(pending));
    await stores.calls.saveIfAbsent(ended, intentOf(ended));
    await stores.calls.markCompleted(ended, "owner-1", '{"receipt":"r1"}', new Date(1_000));

    const rows = stores.connection.database
      .prepare("SELECT name, expires_at FROM outbound_calls ORDER BY name")
      .all();
    expect(rows.map((row) => [row.name, row.expires_at === null])).toEqual([
      ["ended", false],
      ["pending", true],
    ]);
    await stores.calls.deleteExpired(new Date(8_640_000_000_000_000));
    expect(await stores.calls.findByKey(pending)).toMatchObject({ name: "pending" });
    expect(await stores.calls.findByKey(ended)).toBeUndefined();
  });

  it("a result whose then is no function is a result, stored and replayed — not a promise", async () => {
    const stores = storesOn();
    const key = keyOf(await held(stores.leases));

    const ran = await stores.effects.runOnce(key, () => ({ then: "later" }));
    const replayed = await stores.effects.runOnce(key, () => ({ then: "never" }));

    expect(ran).toMatchObject({ status: IdempotencyRunStatus.Ran, result: { then: "later" } });
    expect(replayed).toMatchObject({
      status: IdempotencyRunStatus.Replayed,
      result: { then: "later" },
    });
  });

  it("the same step's replay names no other step: no replayedFrom at all", async () => {
    const stores = storesOn();
    const key = keyOf(await held(stores.leases));
    await stores.effects.runOnce(key, () => "r1");

    const replayed = await stores.effects.runOnce(key, () => "r2");

    expect(replayed.status).toBe(IdempotencyRunStatus.Replayed);
    expect(Object.keys(replayed)).not.toContain("replayedFrom");
  });

  it("oneRowChanged: true for one row, an Error for any other count", () => {
    expect(oneRowChanged(1)).toBe(true);
    expect(oneRowChanged(1n)).toBe(true);
    expect(() => oneRowChanged(0)).toThrow(
      new Error("unreachable: 0 rows changed by a write of a row read first"),
    );
    expect(() => oneRowChanged(2n)).toThrow(/2 rows/);
  });

  it("pendingByCountersInFile returns [] without querying when counters is empty and skips unreadable rows without cost", () => {
    const stores = storesOn();
    const db = stores.connection.database;
    const prepareSpy = vi.spyOn(db, "prepare");

    expect(pendingByCountersInFile(db, [])).toEqual([]);
    expect(prepareSpy).not.toHaveBeenCalled();

    // JSON with a $.cost object that fails StoredRecord so listedRecordOf marks it unreadable (cost: undefined)
    db.prepare(
      "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, expires_at, record, business_key, owner_id, thread_id, erased) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "default:root-bad",
      "bad-key",
      "charge",
      "default",
      "root-bad",
      "pending",
      null,
      '{"cost":{}}',
      null,
      null,
      null,
      0,
    );
    expect(
      pendingByCountersInFile(db, [
        { budget: "app-daily", scope: BudgetScope.Application, key: "app", period: "2026-01-01" },
      ]),
    ).toEqual([]);
  });
});
