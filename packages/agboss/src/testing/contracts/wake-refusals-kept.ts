import { expect } from "vitest";
import { WakeRefusalKind } from "../../infrastructure/wake-refusals.js";
import { minutes, seconds } from "../../units/index.js";
import { QUEUED, RUNNING, type RefusalCases } from "./wake-refusals-desk.js";
import { refusalOf, registered } from "./wake-refusals-plant.js";

const GROWING = { first: minutes(1), most: minutes(3) };

/** How long a refusal is kept (#786): until its next attempt, or until somebody moves the row, ends its tree or erases it. */
export const KEPT_CASES: RefusalCases = {
  "a row somebody moved counts again, and a slow worker's refusal of what it was writes nothing":
    async (desk) => {
      await desk.planted(RUNNING);
      const seen = await desk.versionOf(desk.row(WakeRefusalKind.Root));
      await desk.refuse(WakeRefusalKind.Root);
      const { leases } = desk.world.stores;
      const lease = await leases.acquire("default", "tree-1", seconds(30));
      if (lease === undefined) throw new Error("no lease");
      await leases.release(lease);
      expect(await desk.demand()).toBe(1);
      expect(await desk.leases.refuseWake(refusalOf(desk.row(WakeRefusalKind.Root), seen))).toBe(
        false,
      );
      expect(await desk.demand()).toBe(1);
      expect(await desk.refusedCount()).toBe(0);
    },
  "the wait doubles with each refusal of one version up to its limit, and one that still hides is left as it is":
    async (desk) => {
      await desk.planted(RUNNING);
      const waits: number[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await desk.refuse(WakeRefusalKind.Root, { wait: GROWING });
        let waited = 0;
        while ((await desk.demand()) === 0) {
          await desk.world.clock.advance(seconds(30));
          waited += 30;
          // half a minute later it still hides, or its time has come: asked again only in the first case
          if ((await desk.demand()) === 0)
            await desk.refuse(WakeRefusalKind.Root, { wait: GROWING });
        }
        waits.push(waited);
      }
      expect(waits).toEqual([60, 120, 180, 180]);
    },
  "the attempts go on over the refuser's own claim, and its wait is kept": async (desk) => {
    await desk.planted(RUNNING);
    const { leases } = desk.world.stores;
    const tried = async (): Promise<void> => {
      const versionBefore = await desk.versionOf(desk.row(WakeRefusalKind.Root));
      const lease = await leases.acquire("default", "tree-1", seconds(30));
      if (lease === undefined) throw new Error("no lease");
      await desk.refuse(WakeRefusalKind.Root, { versionBefore, wait: GROWING });
      await leases.release(lease);
    };
    await tried();
    await desk.world.clock.advance(seconds(30));
    // tried again within the wait: hidden as before, and no longer than before
    await tried();
    expect(await desk.demand()).toBe(0);
    await desk.world.clock.advance(seconds(30));
    expect(await desk.demand()).toBe(1);
    await tried();
    await desk.world.clock.advance(seconds(90));
    expect(await desk.demand()).toBe(0);
    await desk.world.clock.advance(seconds(30));
    expect(await desk.demand()).toBe(1);
  },
  "a claim takes a refused root, and a lease of a refused tree is given": async (desk) => {
    await desk.planted(QUEUED);
    await desk.refuse(WakeRefusalKind.QueuedRoot);
    const { rootQueue, leases } = desk.world.stores;
    expect((await rootQueue.claimNextQueued())?.executionId).toBe("tree-1");
    expect(await leases.acquire("default", "tree-1", seconds(30))).toBeDefined();
  },
  "the sweep removes the refusals of a build nobody lists and of a row that moved on, and no other":
    async (desk) => {
      await desk.planted({ ...RUNNING, rootRow: "queued" });
      const { leases, rootQueue } = desk.world.stores;
      await desk.refuse(WakeRefusalKind.QueuedRoot);
      await desk.refuse(WakeRefusalKind.Root, {
        build: await registered(desk.world.stores, "build-a"),
      });
      expect(await desk.leases.sweepWakeRefusals()).toBe(0);
      await desk.refuse(WakeRefusalKind.Root, { build: { buildId: "gone", buildSequence: 1 } });
      expect(await desk.leases.sweepWakeRefusals()).toBe(1);
      const lease = await leases.acquire("default", "tree-1", seconds(30));
      if (lease === undefined) throw new Error("no lease");
      expect(await desk.leases.sweepWakeRefusals()).toBe(1);
      await rootQueue.claimNextQueued();
      // a claimed row is the same work until it ends
      expect(await desk.leases.sweepWakeRefusals()).toBe(0);
    },
  "a tree's refusals go when its lease is retired and when it is erased": async (desk) => {
    const { leases } = desk.world.stores;
    await desk.planted({ ...RUNNING, rootRow: "queued" });
    const isLeft = async (): Promise<boolean> => (await desk.refusedCount()) > 0;
    await desk.refuse(WakeRefusalKind.QueuedRoot);
    expect(await isLeft()).toBe(true);
    const lease = await leases.acquire("default", "tree-1", seconds(30));
    if (lease === undefined) throw new Error("no lease");
    await leases.retire(lease);
    expect(await isLeft()).toBe(false);

    await desk.refuse(WakeRefusalKind.QueuedRoot);
    expect(await isLeft()).toBe(true);
    await leases.markErased({ tenantId: "default", rootExecutionId: "tree-1" });
    expect(await isLeft()).toBe(false);
  },
  "a tree's refusals go with the lease row of an ended tree": async (desk) => {
    const { leases } = desk.world.stores;
    await desk.planted({ ...RUNNING, rootRow: "queued" });
    await desk.refuse(WakeRefusalKind.QueuedRoot);
    const cutoff = new Date(desk.world.clock.now().getTime() + 1);
    const gone = await leases.deleteEndedTreeMetadataBefore(cutoff, 10, () =>
      Promise.resolve(true),
    );
    // a row that only mirrors a lease a cluster keeps has no end of its own here: it stays, and its refusals with it
    expect(await desk.refusedCount()).toBe(1 - gone.length);
  },
};
