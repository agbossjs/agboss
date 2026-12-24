import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import {
  SUBJECTS,
  type ErasureContractTarget,
  type ErasureStores,
  type ErasureWorld,
  type RawRow,
} from "./erasure-data.js";
import { undeclaredIn } from "./erasure-sweep.js";
import { erased, expectNone, inWorld } from "./erasure-world.js";
import { ROUND_ROBIN, cappedAt } from "./queue-fairness-subject.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";

/** The names a backend gives the tenants' virtual times, as `rawRows` gives them. */
export interface TenantQueueStateNames {
  /** The collection of the rows: `tenant_queue_state`. */
  readonly collection?: string;
  /** The cell that counts a tenant's claims: `claimed_total`. */
  readonly claimedTotal?: string;
}

/** A cutoff after every row, whatever the clock of the set. */
const FAR = new Date("2100-01-01T00:00:00Z");

/** One queue of the set, as the cases use it: queue a row of the tenant, claim one (its tenant). */
interface ErasedQueue {
  readonly save: (tenantId: string, id: string) => Promise<unknown>;
  readonly claim: (fairness: QueueClaimFairness) => Promise<string | undefined>;
}

/** The queues of the set: a store set may have the root queue, the child queue or both, and each keeps the tenants' virtual times. */
function queuesOf({
  rootQueue,
  childQueue,
}: ErasureStores): readonly (readonly [string, ErasedQueue])[] {
  const roots: ErasedQueue | undefined = rootQueue && {
    save: (tenantId, id) => rootQueue.enqueue(queuedRoot(id, { tenantId, threadId: id })),
    claim: async (fairness) =>
      (await rootQueue.claimNextQueued(undefined, undefined, fairness))?.tenantId,
  };
  const children: ErasedQueue | undefined = childQueue && {
    save: (tenantId, id) =>
      childQueue.saveIfAbsent(
        queuedChild(id, {
          tenantId,
          rootExecutionId: `${id}-root`,
          parentExecutionId: `${id}-root`,
        }),
      ),
    claim: async (fairness) =>
      (await childQueue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness))?.tenantId,
  };
  const queues = [
    ...(roots === undefined ? [] : [["root", roots] as const]),
    ...(children === undefined ? [] : [["child", children] as const]),
  ];
  if (queues.length === 0)
    throw new Error(
      "the target has no rootQueue and no childQueue: no fair claim leaves a virtual time",
    );
  return queues;
}

const tenants = [...new Set(SUBJECTS.map((subject) => subject.tenantId))];

/** Each tenant's claims as the rows say them, a row for each level it claimed at: `t-a 3`. */
const claimsIn = (rows: readonly RawRow[], collection: string, claimedTotal: string): string[] =>
  rows
    .filter((row) => row.collection === collection)
    .map(({ cells }) => {
      const tenant = tenants.find((tenantId) => Object.values(cells).includes(tenantId));
      return `${tenant ?? "unknown"} ${cells[claimedTotal] ?? "?"}`;
    })
    .sort();

/** Tenants that came once and are gone: the retention leaves no state of them. */
async function expectNoneKept(world: ErasureWorld, collection: string): Promise<void> {
  const { rootQueue, childQueue } = world.stores;
  if (rootQueue === undefined) {
    // the retention of the tenants' states is the root queue's: a set without one has nothing to run
    expect(childQueue).toBeDefined();
    return;
  }
  const states = async () =>
    (await world.rawRows()).filter((row) => row.collection === collection).length;
  for (let number = 1; number <= 20; number += 1) {
    const [tenantId, id] = [`once-${String(number)}`, `once-root-${String(number)}`];
    await rootQueue.enqueue(queuedRoot(id, { tenantId, threadId: id }));
    const claimed = await rootQueue.claimNextQueued(undefined, undefined, ROUND_ROBIN);
    expect(claimed?.tenantId).toBe(tenantId);
    await rootQueue.completeByTenantIdAndExecutionId(tenantId, id, ExecutionRecordStatus.Answered);
  }
  expect(await states()).toBe(20);

  await rootQueue.deleteExpiredBefore(FAR);
  expect(await states()).toBe(0);
}

/**
 * `tenantQueueStateErasureContract` (#1616): what a fair claim keeps of a tenant — its virtual time at each level, keyed by the tenant and the level —
 * under an erasure, through each queue the set has. Every claim is counted once (`claimed_total`, claims made at once too); an
 * owner's erasure leaves the rows, a tenant's leaves none of its own and the other's where it was, and the places its running
 * rows took are free. Standalone, beside `erasureContract`: only a store set whose queues claim fairly runs it. `names` are the
 * backend's own, as `rawRows` gives them.
 */
export function tenantQueueStateErasureContract(
  target: ErasureContractTarget,
  names: TenantQueueStateNames = {},
): void {
  const { collection = "tenant_queue_state", claimedTotal = "claimed_total" } = names;

  describe(`tenant queue state erasure (${target.name})`, () => {
    it("a tenant's erasure deletes the virtual time its claims left and frees its places, and no other tenant's; an owner's erasure leaves it", () =>
      inWorld(target, async (world) => {
        const { stores } = world.world;
        const queues = queuesOf(stores);
        const stateRows = async () => {
          const rows = await world.world.rawRows();
          expectNone(undeclaredIn(stores, rows), "in the raw rows and in no data map");
          return claimsIn(rows, collection, claimedTotal);
        };
        for (const [name, queue] of queues) {
          for (const tenantId of tenants)
            for (const number of [1, 2, 3])
              await queue.save(tenantId, `${tenantId}-${name}-${String(number)}`);
          // three rows of each tenant claimed at once: in turn, and none of the six claims' counts lost
          const claimed = await Promise.all(
            Array.from({ length: tenants.length * 3 }, () => queue.claim(ROUND_ROBIN)),
          );
          expect(claimed.sort()).toStrictEqual(tenants.flatMap((id) => [id, id, id]).sort());
        }
        // a row for each queue: the levels share nothing
        const [ofA, ofB] = ["t-a 3", "t-b 3"].map((row) => queues.map(() => row));
        expect(await stateRows(), "each claim is counted once").toStrictEqual([ofA, ofB].flat());

        await erased(world, { tenantId: "t-a", ownerId: "o-1" });
        expect(await stateRows()).toStrictEqual([ofA, ofB].flat());
        await erased(world, { tenantId: "t-a" });
        expect(await stateRows()).toStrictEqual(ofB);

        for (const [name, queue] of queues) await queue.save("t-a", `t-a-${name}-new`);
        const [first] = queues;
        // the erased tenant's running rows count no more: a cap of one has its place free, and one only
        expect(await first?.[1].claim(cappedAt(1))).toBe("t-a");
        for (const [, queue] of queues) expect(await queue.claim(cappedAt(1))).toBeUndefined();
      }));

    it("the retention leaves no state of tenants that came once: their number does not grow the rows", () =>
      inWorld(target, ({ world }) => expectNoneKept(world, collection)));
  });
}
