/**
 * The sweep of the snapshots beside the queues, on the core's stores: SQLite and in memory keep the snapshot a waiting or claimed
 * row names, and a store that looks at only one queue, or at waiting rows only, fails the case that says so.
 */
import { describe, expect, it, vi } from "vitest";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type {
  ErasureContractTarget,
  ErasureStores,
} from "../../src/testing/contracts/erasure-data.js";
import {
  snapshotSweepCases,
  snapshotSweepContract,
} from "../../src/testing/contracts/snapshot-sweep.contract.js";
import { sqliteErasureTarget } from "../infrastructure/contracts/erasure-world.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** The in-memory stores over one database; `records` may be given another one: a store that sees no queue. */
const inMemory = (
  change: (stores: ErasureStores, database: InMemoryDatabase) => ErasureStores = (stores) => stores,
  recordsOn: (database: InMemoryDatabase) => InMemoryDatabase = (database) => database,
): ErasureContractTarget => ({
  name: "in-memory",
  world: ({ clock, storeClock, application }) => {
    const database = new InMemoryDatabase();
    return {
      stores: change(
        {
          leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
          records: new InMemoryExecutionRecordRepository(
            clock,
            randomIdGenerator,
            recordsOn(database),
          ),
          childQueue: new InMemoryChildExecutionQueueRepository(clock, application, database),
          rootQueue: new InMemoryRootExecutionQueueRepository(
            storeClockOf(clock),
            application,
            database,
          ),
        },
        database,
      ),
      rawRows: () => Promise.resolve([]),
    };
  },
});

snapshotSweepContract(inMemory());
snapshotSweepContract(sqliteErasureTarget());

/** What each case of `target` ends with: `passed`, `skipped: why`, or the failure's first line. */
async function outcomesOf(target: ErasureContractTarget): Promise<readonly string[]> {
  const outcomes: string[] = [];
  for (const one of snapshotSweepCases(target)) {
    const skip = vi.fn<(reason: string) => void>();
    const failure = await one.run(skip).then(
      () => undefined,
      (error: unknown) => (error as Error).message.split("\n")[0],
    );
    const [skipped] = skip.mock.calls;
    outcomes.push(failure ?? (skipped === undefined ? "passed" : `skipped: ${skipped[0]}`));
  }
  return outcomes;
}

/** A view of the queues without the claimed rows. */
const waitingOnly = (database: InMemoryDatabase): InMemoryDatabase => {
  const seen = new InMemoryDatabase();
  const view = <TRow extends { readonly status: string }>(rows: ReadonlyMap<string, TRow>) => ({
    values: () => [...rows.values()].filter((row) => row.status === "queued").values(),
  });
  return Object.assign(seen, {
    rootQueue: view(database.rootQueue),
    childQueue: view(database.childQueue),
  });
};

describe("stores broken on purpose fail the cases of the snapshots of queued work", () => {
  it("one whose sweep reads no queue loses the snapshot of a waiting root and of a waiting child", async () => {
    const outcomes = await outcomesOf(inMemory(undefined, () => new InMemoryDatabase()));

    expect(outcomes).toHaveLength(2);
    for (const outcome of outcomes) expect(outcome).toMatch(/^queued: the sweep keeps/);
  });

  it("one whose sweep reads the waiting rows only loses the snapshot of a claimed one", async () => {
    const outcomes = await outcomesOf(inMemory(undefined, waitingOnly));

    expect(outcomes).toHaveLength(2);
    for (const outcome of outcomes) expect(outcome).toMatch(/^claimed: the sweep keeps/);
  });

  it("a target without a queue shows its case as skipped, by the store's name", async () => {
    const outcomes = await outcomesOf(
      inMemory(({ leases, records, childQueue }) => ({
        leases,
        ...(records === undefined ? {} : { records }),
        ...(childQueue === undefined ? {} : { childQueue }),
      })),
    );

    expect(outcomes).toEqual(["skipped: the erasure target's world has no rootQueue", "passed"]);
  });
});
