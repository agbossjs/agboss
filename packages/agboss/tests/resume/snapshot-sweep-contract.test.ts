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
import type { BuildStore, StoredSnapshot } from "../../src/turns/index.js";
import { sqliteErasureTarget } from "../infrastructure/contracts/erasure-world.js";
import { storeClockOf } from "../helpers/store-clock.js";

const IN_ONE_STEP = "in memory a sweep is one synchronous step";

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
      snapshotSweep: { declined: IN_ONE_STEP },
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

const UNCLAIMED: readonly string[] = ["queued", "paused"];

/** A view of the queues without the claimed rows: those nobody claimed, parked ones among them (#1890). */
const waitingOnly = (database: InMemoryDatabase): InMemoryDatabase => {
  const seen = new InMemoryDatabase();
  const view = <TRow extends { readonly status: string }>(rows: ReadonlyMap<string, TRow>) => ({
    values: () => [...rows.values()].filter((row) => UNCLAIMED.includes(row.status)).values(),
  });
  return Object.assign(seen, {
    rootQueue: view(database.rootQueue),
    childQueue: view(database.childQueue),
  });
};

/** Something that happens once, and who waits for it. */
function signal(): { readonly given: Promise<void>; readonly give: () => void } {
  let give = (): void => undefined;
  const given = new Promise<void>((resolve) => {
    give = resolve;
  });
  return {
    given,
    give: () => {
      give();
    },
  };
}

/** The held sweep's case for a store whose sweep is one step. */
const ONE_STEP = `skipped: declined: ${IN_ONE_STEP}`;

describe("stores broken on purpose fail the cases of the snapshots of queued work", () => {
  it("one whose sweep reads no queue loses the snapshot of a waiting root and of a waiting child", async () => {
    const outcomes = await outcomesOf(inMemory(undefined, () => new InMemoryDatabase()));

    expect(outcomes).toHaveLength(4);
    for (const outcome of outcomes.slice(0, 3)) expect(outcome).toMatch(/^queued: the sweep keeps/);
    expect(outcomes[3]).toBe(ONE_STEP);
  });

  it("one whose sweep reads the unclaimed rows only loses the snapshot of a claimed one", async () => {
    const outcomes = await outcomesOf(inMemory(undefined, waitingOnly));

    expect(outcomes).toHaveLength(4);
    for (const outcome of outcomes.slice(0, 2))
      expect(outcome).toMatch(/^claimed: the sweep keeps/);
    expect(outcomes.slice(2)).toEqual(["passed", ONE_STEP]);
  });

  it("a target without a queue shows its case as skipped, by the store's name", async () => {
    const outcomes = await outcomesOf(
      inMemory(({ leases, records, childQueue }) => ({
        leases,
        ...(records === undefined ? {} : { records }),
        ...(childQueue === undefined ? {} : { childQueue }),
      })),
    );

    const noQueue = "skipped: the erasure target's world has no rootQueue";
    expect(outcomes).toEqual([noQueue, "passed", noQueue, noQueue]);
  });

  /**
   * A server's store whose sweep decides and removes in two steps. `isLocked`: its `ensureSnapshot` waits for the sweep in
   * progress, as the port asks; else it only looks, and sees the snapshot that is about to go.
   */
  const inTwoSteps = (isLocked: boolean): ErasureContractTarget => ({
    name: "in two steps",
    world: async (context) => {
      const world = await inMemory().world(context);
      const { records } = world.stores;
      if (records === undefined) throw new Error("records");
      const saved = new Map<string, StoredSnapshot>();
      let sweep: { readonly waited: () => void; readonly end: Promise<void> } | undefined;
      const save = ({ snapshotHash, snapshotFormatVersion, payload }: StoredSnapshot): void => {
        if (!saved.has(snapshotHash))
          saved.set(snapshotHash, { snapshotHash, snapshotFormatVersion, payload });
      };
      const builds: BuildStore = {
        ...records.builds,
        registerBuild: (registration) => {
          save(registration);
          return records.builds.registerBuild(registration);
        },
        ensureSnapshot: async (snapshot) => {
          if (isLocked && sweep !== undefined) {
            sweep.waited();
            await sweep.end;
          }
          save(snapshot);
        },
        listSnapshots: () => Promise.resolve([...saved.values()]),
      };
      return {
        ...world,
        stores: { ...world.stores, records: Object.create(records, { builds: { value: builds } }) },
        snapshotSweep: {
          hold: () => {
            const found = [...saved.keys()];
            const waits = signal();
            const ends = signal();
            sweep = { waited: waits.give, end: ends.given };
            return Promise.resolve({
              blocked: () => waits.given,
              commit: () => {
                for (const hash of found) saved.delete(hash);
                ends.give();
                return Promise.resolve(found.length);
              },
            });
          },
        },
      };
    },
  });

  it("a world that neither holds a sweep nor says why fails the case", async () => {
    const silent: ErasureContractTarget = {
      name: "silent",
      world: async (context) => {
        const world = await inMemory().world(context);
        return { stores: world.stores, rawRows: () => world.rawRows() };
      },
    };

    expect((await outcomesOf(silent))[3]).toMatch(
      /no snapshotSweep: give its hold, or \{ declined/,
    );
  });

  it("one whose ensureSnapshot only looks loses the snapshot to a sweep in progress; one that waits for it does not", async () => {
    expect((await outcomesOf(inTwoSteps(true)))[3]).toBe("passed");
    expect((await outcomesOf(inTwoSteps(false)))[3]).toMatch(
      /^the snapshot of the queued root is stored after the sweep/,
    );
  });
});
