import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../../infrastructure/root-execution-queue.repository.js";
import { days } from "../../units/index.js";
import type { ErasureCase } from "./erasure-cases.js";
import { endedRootCase, isQueuedIn, rootOf } from "./erasure-collected-root.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { ran, rowsWith, type QueueStores } from "./erasure-swept-root.js";
import { erased, type Case } from "./erasure-world.js";
import { OWNER, TENANT } from "./tree-data-probe-world.js";

const SLOT = "application:nightly:1767603600000";
const PERSONAL = "input-of-an-erased-person";
const LONG_AGO = new Date(0);

const slotRoot = (id: string): QueuedRootExecution => ({
  ...rootOf(id),
  payload: JSON.stringify({ input: { text: PERSONAL } }),
  scheduleSlotKey: SLOT,
});

/** The slot's root brought to `status`. */
async function holding(stores: QueueStores, status: ExecutionRecordStatus): Promise<void> {
  const { Queued, Running } = ExecutionRecordStatus;
  if (status !== Queued && status !== Running) {
    await ran(stores, "holder", status, slotRoot("holder"));
    return;
  }
  const tree = { tenantId: TENANT, rootExecutionId: "holder" };
  const locators = { ownerId: OWNER, threadId: "holder-thread" };
  await stores.leases.claimExecutionId({ ...tree, ...locators, executionId: "holder" });
  await stores.rootQueue.enqueue(slotRoot("holder"));
  if (status === Running) await stores.rootQueue.claimNextQueued();
}

type Erasing = (world: Case, stores: QueueStores) => Promise<unknown>;

/** Who takes the holder's data: its owner's erasure, or the sweep that finishes one that left the row behind. */
const ERASING: readonly (readonly [string, Erasing])[] = [
  ["its owner is erased", (world) => erased(world, { tenantId: TENANT, ownerId: OWNER })],
  [
    "a sweep finishes its erasure",
    async (_, { leases, rootQueue }) => {
      await leases.markErased({ tenantId: TENANT, rootExecutionId: "holder" });
      expect(await rootQueue.deleteExpiredBefore(LONG_AGO)).toBe(1);
    },
  ],
];

const HOLDERS = [
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Answered,
  ExecutionRecordStatus.Paused,
] as const;

const erasedSlotCase = (
  target: ErasureContractTarget,
  status: ExecutionRecordStatus,
  [when, erasing]: (typeof ERASING)[number],
): ErasureCase =>
  endedRootCase(
    target,
    `the slot of a schedule whose root is ${status} when ${when} stays taken: a marker that names nobody refuses every root of the slot, until the sweep of the ended rows takes it`,
    async (world, stores) => {
      const { rootQueue } = stores;
      await holding(stores, status);
      await erasing(world, stores);

      // a cancel that comes late changes nothing of the marker
      expect(await rootQueue.withdrawQueuedByExecutionId(TENANT, "holder")).toBe(false);
      expect(await rowsWith(world, PERSONAL)).toBe(0);
      const marker = await rootQueue.findByTenantIdAndExecutionId(TENANT, "holder");
      expect(marker).toMatchObject({ erased: true, payload: null, scheduleSlotKey: SLOT });
      expect(marker?.ownerId).toBeUndefined();
      expect(marker?.threadId).not.toContain("holder-thread");
      expect(await rootQueue.enqueue(slotRoot("holder"))).toEqual({ kind: "erased" });
      expect(await rootQueue.enqueue(slotRoot("next"))).toEqual({ kind: "erased" });
      expect(await isQueuedIn(rootQueue, "next")).toBe(false);

      await world.clock.advance(days(1));
      expect(await rootQueue.deleteExpiredBefore(world.clock.now())).toBe(1);
      expect(await isQueuedIn(rootQueue, "holder")).toBe(false);
      expect(await rootQueue.enqueue(slotRoot("next"))).toMatchObject({ kind: "enqueued" });
    },
  );

/** What an erasure leaves of a schedule's slot (#1615, #1689): the slot was fired, whoever its root was for. */
export const erasureErasedSlotCases = (target: ErasureContractTarget): readonly ErasureCase[] =>
  ERASING.flatMap((erasing) => HOLDERS.map((status) => erasedSlotCase(target, status, erasing)));
