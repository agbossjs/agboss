/**
 * #1616 (review, round 4): a level's virtual time grows by up to 1 000 000 a claim, and a whole number of a claim is exact below 2^53
 * alone: one tenant alone at a level reached that in 104 days at 1 000 claims a second, and SQLite then refused every fair claim there.
 * Past 2^52 a claim now takes `V` off the level's virtual times first, so the turns go on as in a level that began a moment ago.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const ROUND_ROBIN = { strategy: QueueBalancingStrategy.TenantRoundRobin };
const START = Date.parse("2026-01-05T09:00:00Z");

/** The virtual times of the root level: its own, and its tenants'. */
interface Times {
  readonly systemTime: number;
  readonly tenants: Readonly<Record<string, number>>;
}

interface OpenedRoots {
  readonly roots: RootExecutionQueueRepository;
  readonly write: (times: Times) => void;
  readonly systemTime: () => number;
}

function inMemoryRoots(): OpenedRoots {
  const database = new InMemoryDatabase();
  const application = applicationOn("rebase", "i-1");
  return {
    roots: new InMemoryRootExecutionQueueRepository(
      storeClockOf(new VirtualClock()),
      application,
      database,
    ),
    write: ({ systemTime, tenants }) => {
      const updatedAt = new Date(START);
      const states = Object.entries(tenants).map(
        ([id, virtualTime]) => [id, { virtualTime, claimedTotal: 1, updatedAt }] as const,
      );
      database.queueLevels.set("root:1", { systemTime, updatedAt, tenants: new Map(states) });
    },
    systemTime: () => database.queueLevels.get("root:1")?.systemTime ?? 0,
  };
}

function sqliteRoots(): OpenedRoots {
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const { database } = connection;
  const clock = new VirtualClock();
  return {
    roots: new SqliteRootExecutionQueueRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path, "i-1"),
    ),
    write: ({ systemTime, tenants }) => {
      database
        .prepare(
          "INSERT INTO queue_system_time (queue, depth, virtual_time, updated_at) VALUES ('root', 1, ?, ?)",
        )
        .run(systemTime, START);
      for (const [id, virtualTime] of Object.entries(tenants))
        database
          .prepare(
            `INSERT INTO tenant_queue_state (tenant_id, queue, depth, virtual_time, claimed_total, updated_at)
             VALUES (?, 'root', 1, ?, 1, ?)`,
          )
          .run(id, virtualTime, START);
    },
    systemTime: () =>
      Number(database.prepare("SELECT virtual_time FROM queue_system_time").get()?.virtual_time),
  };
}

/** The order of 12 claims with `V` at `systemTime`: `A` just charged, `B` ahead by a third of a turn, `C` far behind, `D` new; one is put back. */
async function turnsAt({ roots, write }: OpenedRoots, systemTime: number): Promise<string> {
  write({ systemTime, tenants: { A: systemTime + 1_000_000, B: systemTime + 333_333, C: 0 } });
  for (const [index, tenant] of ["A", "B", "C", "D"].entries())
    for (let number = 1; number <= 4; number += 1)
      await roots.enqueue(
        queuedRoot(`${tenant}-${String(number)}`, {
          tenantId: tenant,
          threadId: `${tenant}-${String(number)}`,
          queuedAt: new Date(START + index * 100 + number),
        }),
      );
  const claimed: string[] = [];
  for (let claim = 1; claim <= 12; claim += 1) {
    const root = await roots.claimNextQueued(undefined, undefined, ROUND_ROBIN);
    claimed.push(root?.executionId ?? "-");
    if (claim === 3 && root?.claimedAt !== undefined)
      await roots.requeueIfClaimed(root.tenantId, root.executionId, root.claimedAt);
  }
  return claimed.join(" ");
}

describe.each([
  ["in memory", inMemoryRoots],
  ["SQLite", sqliteRoots],
])("#1616: a level whose virtual time grew very large, %s", (_name, open) => {
  it.each([
    ["at 2^52", 2 ** 52],
    ["a turn below 2^52", 2 ** 52 - 1_000_000],
    ["near 2^53", 2 ** 53 - 2_000_000],
  ])("goes on with the same turns %s, its times small again", async (_at, systemTime) => {
    const young = await turnsAt(open(), 5_000_000);
    const old = open();

    expect(await turnsAt(old, systemTime)).toBe(young);
    expect(old.systemTime()).toBeLessThan(20_000_000);
  });

  it("leaves a level below that alone", async () => {
    const level = open();
    await turnsAt(level, 1_000_000_000);

    expect(level.systemTime()).toBeGreaterThan(1_000_000_000);
  });
});
