/**
 * #1471 (sqlite-calls shard) — the erasure surface of the outbound-call store and of the child queue on a SQLite file:
 * each executes its own data map (a tenant's erasure of an empty store reports its collections) and scrubs the log of
 * its own connection.
 */
import { describe, expect, it } from "vitest";
import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteOutboundCallRepository } from "../../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const target = {
  scope: { kind: ErasureKind.Tenant, tenantId: "t" } as const,
  keys: () => Promise.resolve({ roots: [], threads: [] }),
};

describe("#1471: the erasure surface of the call stores", () => {
  it("the outbound-call store executes its map and scrubs its file", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const calls = new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock()));
    expect(await calls.eraseData(target)).toEqual({
      erased: {},
      tombstoned: { outbound_calls: 0 },
      cleared: {},
      notSelected: [],
    });
    expect(await calls.scrubStorage()).toEqual({ file: connection.path, isClean: true });
  });

  it("the child queue executes its map and scrubs its file", async () => {
    const path = temporarySqlitePath();
    const connection = connectionTo(path);
    const queue = new SqliteChildExecutionQueueRepository(
      connection,
      new VirtualClock(),
      applicationOn(path),
    );
    const report = await queue.eraseData(target);
    expect(report.erased).toEqual({ child_execution_queue: 0, tenant_queue_state: 0 });
    expect(await queue.scrubStorage()).toEqual({ file: connection.path, isClean: true });
  });
});
