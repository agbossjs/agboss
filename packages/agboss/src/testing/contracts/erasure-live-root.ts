import { expect } from "vitest";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { days } from "../../units/index.js";
import { endedRootCase, isQueuedIn, leasesRemoved, rootOf } from "./erasure-collected-root.js";
import type { ErasureCase } from "./erasure-cases.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { LEASE, collect, nothingHeld } from "./execution-lease-fence-gc.cases.js";
import { OWNER, TENANT, emptyTree } from "./tree-data-probe-world.js";

/** Brings the claimed root `id` into a state in which it is not over. */
type Reached = (
  stores: {
    readonly leases: ExecutionLeaseRepository;
    readonly rootQueue: RootExecutionQueueRepository;
  },
  id: string,
) => Promise<unknown>;

const taken = async (leases: ExecutionLeaseRepository, id: string) => {
  const lease = await leases.acquire(TENANT, id, LEASE);
  if (lease === undefined) throw new Error(`${id} must be free`);
  return lease;
};

/** What a root that is not over may be in, each with the lease row it leaves: none, one that ran out, a released one. */
const STATES: readonly (readonly [string, Reached])[] = [
  ["not begun", () => Promise.resolve()],
  ["running", ({ leases }, id) => taken(leases, id)],
  ["parked", async ({ leases }, id) => leases.release(await taken(leases, id))],
  [
    "held",
    async ({ leases }, id) => {
      const lease = await taken(leases, id);
      const why = { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-a" };
      await leases.raiseFrameworkHold({ tenantId: TENANT, rootExecutionId: id }, why);
      await leases.release(lease);
    },
  ],
  [
    "waiting between two claims",
    async ({ leases, rootQueue }, id) => {
      const claimed = await rootQueue.claimNextQueued();
      await leases.release(await taken(leases, id));
      if (claimed?.claimedAt instanceof Date)
        await rootQueue.requeueIfClaimed(TENANT, claimed.executionId, claimed.claimedAt);
    },
  ],
];

const keyedRootOf = (id: string, key: string) => ({
  ...rootOf(id),
  idempotencyKeyDigest: key,
  fingerprint: "print",
  idempotencyExpiresAt: new Date("2999-01-01"),
});

const liveCase = (
  target: ErasureContractTarget,
  [state, reached]: (typeof STATES)[number],
): ErasureCase =>
  endedRootCase(
    target,
    `a root that is ${state} is never \`ended\`, long after both sweeps ran: saved again it is replayed, by its id and by its business key, and one whose first save never landed is queued`,
    async (world, { leases, rootQueue }) => {
      for (const id of ["live", "unsaved"])
        await leases.claimExecutionId({
          tenantId: TENANT,
          executionId: id,
          rootExecutionId: id,
          ownerId: OWNER,
          threadId: `${id}-thread`,
        });
      await rootQueue.enqueue(keyedRootOf("live", "key-live"));
      await reached({ leases, rootQueue }, "live");
      await reached({ leases, rootQueue }, "unsaved");
      await leasesRemoved(world, false);
      expect(await collect(leases, world.clock.now(), 10, nothingHeld)).toEqual([]);

      const first = { kind: "replayed", row: { executionId: "live" } };
      expect(await rootQueue.enqueue(keyedRootOf("live", "key-live"))).toMatchObject(first);
      expect(await rootQueue.enqueue(keyedRootOf("again", "key-live"))).toMatchObject(first);
      expect(await rootQueue.enqueue(rootOf("unsaved"))).toMatchObject({ kind: "enqueued" });
      expect(await isQueuedIn(rootQueue, "again")).toBe(false);
    },
  );

const keptLeaseCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "a root that waits or runs in the queue keeps its lease, though the sweep of the leases is told that its tree ended: it can still be leased, and the lease goes once its row ended",
    async ({ clock }, { leases, rootQueue }) => {
      for (const id of ["running", "queued"]) {
        await emptyTree(leases, id, `${id}-thread`);
        await rootQueue.enqueue(rootOf(id));
        if (id === "running") await rootQueue.claimNextQueued();
      }
      const swept = async () => {
        await clock.advance(days(400));
        const gone = await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () =>
          Promise.resolve(true),
        );
        return gone.map(({ rootExecutionId }) => rootExecutionId);
      };

      expect(await swept()).toEqual([]);
      const { Answered } = ExecutionRecordStatus;
      expect(await rootQueue.completeByTenantIdAndExecutionId(TENANT, "running", Answered)).toBe(
        true,
      );
      expect(await swept()).toEqual(["running"]);
      expect(await leases.acquire(TENANT, "queued", LEASE)).toBeDefined();
    },
  );

const parkedLeaseCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "a root parked before it began (#1890) is no ended one: neither the retention of the queue nor the sweep of the leases, told that its tree ended, removes anything of it, and queued again it is claimed with its payload and leased",
    async ({ clock }, { leases, rootQueue }) => {
      await emptyTree(leases, "parked", "parked-thread");
      await rootQueue.enqueue(rootOf("parked"));
      const claimed = await rootQueue.claimNextQueued();
      const lease = await taken(leases, "parked");
      expect(
        await rootQueue.parkByTenantIdAndExecutionId(TENANT, "parked", claimed?.claimedAt),
      ).toBe(true);
      await leases.release(lease);
      await clock.advance(days(400));

      expect(await rootQueue.deleteExpiredBefore(clock.now())).toBe(0);
      expect(
        await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true)),
      ).toEqual([]);

      expect(await rootQueue.unparkByTenantIdAndExecutionId(TENANT, "parked")).toBe(true);
      const { payload } = rootOf("parked");
      expect(await rootQueue.claimNextQueued()).toMatchObject({ executionId: "parked", payload });
      expect(await leases.acquire(TENANT, "parked", LEASE)).toBeDefined();
    },
  );

/** A retry of a root that is not over (#1689): the queue never tells it that its root ended, whatever its lease row looks like. */
export const erasureLiveRootCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  ...STATES.map((state) => liveCase(target, state)),
  keptLeaseCase(target),
  parkedLeaseCase(target),
];
