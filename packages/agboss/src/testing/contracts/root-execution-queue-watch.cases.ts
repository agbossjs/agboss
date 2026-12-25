import { expect } from "vitest";
import type { ChildExecutionQueueWatch } from "../../infrastructure/child-queue-results.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { CapabilityCheck, ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { queuedRoot as root } from "./queued-root.js";
import { StoreCapability } from "./store-capability.js";

type Instances = ContractInstances<RootExecutionQueueRepository>;

/** A wake-up to wait for: `next()` resolves at the watch's next call (the case's timeout bounds it). */
function wakeUps(): { readonly onQueued: () => void; next(): Promise<void> } {
  let woken: () => void = () => undefined;
  let pending = new Promise<void>((resolve) => (woken = resolve));
  return {
    onQueued: () => {
      woken();
    },
    next: async () => {
      await pending;
      pending = new Promise<void>((resolve) => (woken = resolve));
    },
  };
}

type WatchOf = (onQueued: () => void) => Promise<ChildExecutionQueueWatch>;

/** The store's `watchQueued`, bound: the case runs only on a store that has one (`WATCH`). */
const watchOf = (queue: RootExecutionQueueRepository): WatchOf => {
  if (queue.watchQueued === undefined) throw new Error("the store has no watchQueued");
  return queue.watchQueued.bind(queue);
};

/** `watchQueued` is optional (#831): its cases run when the store declares `StoreCapability.WatchQueued`, and are skipped for one that does not. */
const WATCH: CapabilityCheck<RootExecutionQueueRepository> = {
  capability: StoreCapability.WatchQueued,
  isPresent: (queue) => queue.watchQueued !== undefined,
  without: "a root queued on another instance waits for the worker's sweep (#1614)",
};

/**
 * #1614: a store's watch (`watchQueued`, optional) wakes an instance when any instance queues a root — a new one, one
 * queued again or a parked one queued again (#1890) — and closes. A store without one is never woken: its cases are skipped, never passed (#799).
 */
export const ROOT_QUEUE_WATCH_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a root queued on another instance wakes the watch; it is claimed on the wake-up",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      const wake = wakeUps();
      const watch = await watchOf(second)(wake.onQueued);
      try {
        await first.enqueue(root("r-1"));
        await wake.next();
        const claimed = await second.claimNextQueued();
        expect(claimed).toMatchObject({ executionId: "r-1", instanceId: "instance-2" });

        // a claim given back — by the other instance — is queued again: a wake-up too
        await first.requeueIfClaimed("default", "r-1", claimed?.claimedAt ?? new Date(0));
        await wake.next();
        expect(await second.claimNextQueued()).toMatchObject({ executionId: "r-1" });
      } finally {
        await watch.close();
      }
    },
  },
  {
    name: "a parked root queued again wakes the watch; it is claimed on the wake-up (#1890)",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.enqueue(root("r-1"));
      await first.parkByTenantIdAndExecutionId("default", "r-1");
      // opened now, so that only the unpark can wake it
      const wake = wakeUps();
      const watch = await watchOf(second)(wake.onQueued);
      try {
        // on the wake-up itself: one sent before the write is visible finds nothing
        const claimed = wake.next().then(() => second.claimNextQueued());
        expect(await first.unparkByTenantIdAndExecutionId("default", "r-1")).toBe(true);
        expect(await claimed).toMatchObject({ executionId: "r-1" });
      } finally {
        await watch.close();
      }
    },
  },
  {
    name: "two watches of one instance are woken alike, and each closes on its own",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      const [one, two] = [wakeUps(), wakeUps()];
      const watches = [await watchOf(first)(one.onQueued), await watchOf(first)(two.onQueued)];
      await watches[0]?.close();

      await second.enqueue(root("r-1"));

      await two.next();
      await watches[1]?.close();
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
    },
  },
  {
    name: "a watch that is closed is woken no more, and a watch beside it still is",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      let woken = 0;
      const beside = wakeUps();
      const closed = await watchOf(first)(() => {
        woken += 1;
      });
      const open = await watchOf(first)(beside.onQueued);
      await closed.close();

      await second.enqueue(root("r-1"));

      await beside.next();
      expect(woken).toBe(0);
      await open.close();
    },
  },
];
