/**
 * #1609, PR review r3 S5: the erasure contract races the root queue's own `enqueue`. A queue that checks the tree's fence and then
 * inserts, with nothing locked between the two, passed every case and left the row of an erased tree: it fails the race.
 */
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import type { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { boundToSource } from "../../../src/infrastructure/sqlite/sqlite-erasure-source.js";
import { INSERT_SQL, valuesOf } from "../../../src/infrastructure/sqlite/sqlite-root-queue-rows.js";
import { erasureCases } from "../../../src/testing/contracts/erasure-cases.js";
import { erasureEndedRootCases } from "../../../src/testing/contracts/erasure-collected-root.js";
import type {
  ErasureContractTarget,
  ErasureStores,
} from "../../../src/testing/contracts/erasure-data.js";
import { erasureErasedSlotCases } from "../../../src/testing/contracts/erasure-erased-slot.js";
import { erasureLiveRootCases } from "../../../src/testing/contracts/erasure-live-root.js";
import { erasureSweptRootCases } from "../../../src/testing/contracts/erasure-swept-root.js";
import { erasureWithdrawnRootCases } from "../../../src/testing/contracts/erasure-withdrawn-root.js";
import { sqliteErasureTarget } from "../../infrastructure/contracts/erasure-world.js";

const RACE = "a root queued (the root queue's enqueue), written while its tree is marked";

/** The set with a root queue whose `enqueue` locks nothing: the check, a round trip, the insert. */
function lockless(stores: ErasureStores): ErasureStores {
  const queue = stores.rootQueue;
  if (queue === undefined) throw new Error("the set has a root queue");
  const { database } = Reflect.get(stores.leases, "connection") as SqliteConnection;
  const enqueue: RootExecutionQueueRepository["enqueue"] = async (root) => {
    const erased = database
      .prepare(
        `SELECT 1 FROM agboss_tree_fences
         WHERE tenant_id = ? AND root_execution_id = ? AND erased_at IS NOT NULL`,
      )
      .get(root.tenantId, root.executionId);
    // a shadow's source is looked at too (#1665), as unlocked as the rest
    const bound = erased === undefined ? boundToSource(database, root) : undefined;
    if (bound === undefined) return { kind: "erased" };
    for (let turn = 0; turn < 4; turn += 1) await setImmediate();
    database.prepare(INSERT_SQL).run(...valuesOf(bound));
    return { kind: "enqueued", row: bound };
  };
  const rootQueue = new Proxy(queue, {
    get: (target, key) => {
      if (key === "enqueue") return enqueue;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" && key !== "constructor"
        ? (value.bind(target) as unknown)
        : value;
    },
  });
  return { ...stores, rootQueue };
}

/** What the queue answers besides the erasure, which this one knows nothing of: `collected-root-sabotage.test.ts` breaks those. */
const otherAnswers = (target: ErasureContractTarget): ReadonlySet<string> =>
  new Set(
    [
      ...erasureEndedRootCases(target),
      ...erasureLiveRootCases(target),
      ...erasureSweptRootCases(target),
      ...erasureWithdrawnRootCases(target),
      ...erasureErasedSlotCases(target),
    ].map(({ name }) => name),
  );

describe("#1609 S5: the erasure contract holds the root queue's enqueue to its lock", () => {
  it("a queue that checks and then inserts, with no lock, fails the race and nothing else", async () => {
    const real = sqliteErasureTarget();
    const target: ErasureContractTarget = {
      ...real,
      name: "lockless",
      world: async (context) => {
        const world = await real.world(context);
        return { ...world, stores: lockless(world.stores) };
      },
    };
    const failed: string[] = [];
    const others = otherAnswers(target);
    const asked = erasureCases(target).filter(
      ({ name, knownFailing }) => knownFailing === undefined && !others.has(name),
    );
    for (const one of asked) await one.run().catch(() => failed.push(one.name));

    expect(failed).toEqual([expect.stringContaining(RACE)]);
  }, 60_000);

  it("the case is there for every set with a root queue", () => {
    expect(
      erasureCases(sqliteErasureTarget()).filter(({ name }) => name.startsWith(RACE)),
    ).toHaveLength(1);
  });
});
