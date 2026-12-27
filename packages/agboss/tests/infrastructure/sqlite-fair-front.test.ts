/**
 * #1616 M5: beside very many waiting tenants the SQLite queues find a fair claim's row among the first of the queue and keep the sum of
 * the tenants' shares for a few claims. The row is always the one the whole order gives, and the sum is never far off.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fairRowOf,
  orderedRowOf,
  type FairQueue,
} from "../../src/infrastructure/sqlite/sqlite-fair-claim.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { waitingSharesOf } from "../../src/infrastructure/sqlite/sqlite-waiting-tenants.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const T0 = Date.parse("2026-01-05T08:00:00Z");
const TENANTS = 640;
const { TenantRoundRobin, TenantWeighted, TenantLeastInFlight } = QueueBalancingStrategy;
const table = "child_execution_queue";
const QUEUE: FairQueue = { table, eligible: { sql: "", params: [] } };

/** A child queue of `TENANTS` tenants, two rows each: the first tenants' both before any other's, three depths. */
async function crowded() {
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const children = new SqliteChildExecutionQueueRepository(
    connection,
    new VirtualClock(),
    applicationOn(path, "i-1"),
  );
  for (let row = 0; row < TENANTS * 2; row += 1) {
    const tenant = row < 80 ? row % 40 : row % TENANTS;
    await children.saveIfAbsent(
      queuedChild(`c-${String(row).padStart(4, "0")}`, {
        tenantId: `t-${String(tenant)}`,
        tenantWeight: 1 + (tenant % 5),
        depth: 2 + Math.floor((3 * row) / (TENANTS * 2)),
        queuedAt: new Date(T0 + Math.floor(row / 3)),
      }),
    );
  }
  return { database: connection.database, children };
}

afterEach(() => vi.restoreAllMocks());

describe("#1616 M5: a fair claim on SQLite beside many waiting tenants", () => {
  it.each([
    { strategy: TenantRoundRobin },
    { strategy: TenantWeighted },
    { strategy: TenantRoundRobin, maxConcurrentPerTenant: 1 },
    { strategy: TenantRoundRobin, excludeTenantIds: ["t-0", "t-5", "t-9"] },
    { strategy: TenantLeastInFlight },
  ])("$strategy takes the row the whole order gives, at every claim", async (fairness) => {
    const { database, children } = await crowded();
    for (let claim = 0; claim < 250; claim += 1) {
      const whole = orderedRowOf(database, QUEUE, fairness, T0);
      const row = fairRowOf(database, QUEUE, fairness, T0) as { rowid?: number } | undefined;
      const { execution_id: expected } =
        database.prepare(`SELECT execution_id FROM ${table} WHERE rowid = ?`).get(whole ?? null) ??
        {};
      expect(row, `claim ${String(claim)}`).toMatchObject({ execution_id: expected });
      await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness);
    }
  });

  it("reads no waiting tenant when the front of the queue has the row", async () => {
    const { database, children } = await crowded();
    for (const fairness of [{ strategy: TenantRoundRobin }, { strategy: TenantWeighted }]) {
      await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness);
      const prepared = vi.spyOn(database, "prepare");

      expect(
        await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness),
      ).toBeDefined();

      expect(prepared.mock.calls.filter(([sql]) => sql.includes("WITH RECURSIVE"))).toEqual([]);
      const frontLimits = prepared.mock.calls
        .map(([sql]) => /front \(id\).*LIMIT (\d+)/s.exec(sql)?.[1])
        .filter((limit) => limit !== undefined);
      expect(frontLimits).toStrictEqual(["32"]);
      prepared.mockRestore();
    }
  });

  it("uses the wide front (tenants / 8) only when it exceeds FRONT", async () => {
    const { database } = await crowded();
    const first32 = database
      .prepare(
        "SELECT DISTINCT tenant_id FROM child_execution_queue WHERE status = 'queued' ORDER BY depth DESC, queued_at, execution_id LIMIT 32",
      )
      .all() as { tenant_id: string }[];
    const ahead = {
      strategy: TenantRoundRobin,
      excludeTenantIds: first32.map((r) => r.tenant_id),
    };
    const setCount = (tenants: number) => {
      database
        .prepare(
          "INSERT OR REPLACE INTO queue_waiting_shares (queue, depth, is_weighted, tenants, shares, claims_left) VALUES ('child', 4, 0, ?, ?, 5)",
        )
        .run(tenants, tenants);
    };
    const limitsFor = (tenants: number) => {
      setCount(tenants);
      const spy = vi.spyOn(database, "prepare");
      fairRowOf(database, QUEUE, ahead, T0);
      const limits = spy.mock.calls
        .map(([sql]) => /front \(id\).*LIMIT (\d+)/s.exec(sql)?.[1])
        .filter((limit) => limit !== undefined);
      const recursive = spy.mock.calls.some(([sql]) => sql.includes("WITH RECURSIVE"));
      spy.mockRestore();
      return { limits, recursive };
    };

    // 640 / 8 = 80 > 32 -> second look runs with LIMIT 80, no WITH RECURSIVE
    expect(limitsFor(640)).toStrictEqual({ limits: ["32", "80"], recursive: false });
    // 256 / 8 = 32 === FRONT -> skips wide front, falls back to WITH RECURSIVE
    expect(limitsFor(256)).toStrictEqual({ limits: ["32"], recursive: true });
  });

  it("the kept sum follows the tenants that leave within one in 64", async () => {
    const { database } = await crowded();
    database.exec(`UPDATE ${table} SET depth = 2`);
    const counted = () =>
      waitingSharesOf(database, { queue: "child", depth: 2 }, { strategy: TenantRoundRobin });
    expect(counted()).toBe(TENANTS);
    for (let left = 1; left <= 60; left += 1) {
      database.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(`t-${String(left)}`);
      const [sum, waiting] = [counted(), TENANTS - left];
      expect(sum).toBeGreaterThanOrEqual(waiting);
      expect(sum).toBeLessThanOrEqual(waiting + TENANTS / 64);
    }
  });
});
