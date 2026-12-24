import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { DemandQuery } from "../../infrastructure/wake-demand.js";
import {
  WakeRefusalKind,
  WakeRefusalReason,
  type WakeRefusal,
  type WakeRow,
} from "../../infrastructure/wake-refusals.js";
import { minutes, seconds } from "../../units/index.js";
import { StoreConformanceError } from "./store-conformance-check.js";
import { RESTING_PAUSE, treeOf, type PausePlan, type TreePlan } from "./wake-demand-data.js";
import { plantTrees } from "./wake-demand-plant.js";
import type { DemandWorld } from "./wake-demand-world.js";
import { refusalOf, registered, rowsOf } from "./wake-refusals-plant.js";

/**
 * The refusals of the wake demand (#786): what a worker looked at and did not do wakes nobody until its next attempt, and is
 * demand again as soon as anybody moves it. Nothing else reads a refusal: a claim, a sweep and a listing meet the row as before.
 */

type Fields = Partial<Omit<TreePlan, "id">>;
const at = (pause: Partial<PausePlan>): Fields => ({
  record: "paused",
  lease: "released",
  pause: { ...RESTING_PAUSE, ...pause },
});

const RUNNING: Fields = { record: "running", lease: "released" };
const QUEUED: Fields = { rootRow: "queued", record: "queued" };
/** For each kind, a tree that has this work and no other. */
const WORK: readonly (readonly [WakeRefusalKind, Fields])[] = [
  [WakeRefusalKind.Root, RUNNING],
  [WakeRefusalKind.Root, { record: "paused", lease: "released", history: "unpaused" }],
  [WakeRefusalKind.Root, { record: "running", lease: "none" }],
  [WakeRefusalKind.Ending, { ...RUNNING, isCancelRequested: true }],
  [WakeRefusalKind.Ending, { ...at({}), isStopRequested: true }],
  [WakeRefusalKind.QueuedRoot, QUEUED],
  [WakeRefusalKind.Expiry, at({ expiry: "due" })],
  [WakeRefusalKind.Poll, at({ poll: "due" })],
  [WakeRefusalKind.Resend, at({ resend: "old" })],
  [WakeRefusalKind.Notice, at({ notice: "due" })],
];

const GROWING = { first: minutes(1), most: minutes(3) };

export function registerRefusals(open: () => Promise<DemandWorld>): void {
  describe("refused work", () => {
    let world: DemandWorld;
    beforeEach(async () => {
      world = await open();
    });
    afterEach(() => world.close());

    const planted = (fields: Fields): Promise<void> =>
      plantTrees(world.stores, [treeOf("tree-1", fields)], world.clock);
    const row = (kind: WakeRefusalKind): WakeRow => {
      const found = rowsOf(treeOf("tree-1"))[kind];
      if (found === undefined) throw new Error(`no row of ${kind}`);
      return found;
    };
    const demand = async (query: DemandQuery = {}): Promise<number> =>
      (await world.demand(query)).totalWakeDemand;
    const versionOf = async (of: WakeRow): Promise<string> => {
      const version = await calls().wakeVersionOf(of);
      if (version === undefined) throw new Error(`no version of ${of.kind} ${of.rowId}`);
      return version;
    };
    const calls = () => {
      const { leases } = world.stores;
      const { wakeVersionOf, refuseWake, countRefusedWork, sweepWakeRefusals } = leases;
      if (!wakeVersionOf || !refuseWake || !countRefusedWork || !sweepWakeRefusals)
        throw new StoreConformanceError({
          problems: ["the lease store keeps no refusals of work"],
        });
      return {
        wakeVersionOf: wakeVersionOf.bind(leases),
        refuseWake: refuseWake.bind(leases),
        countRefusedWork: countRefusedWork.bind(leases),
        sweepWakeRefusals: sweepWakeRefusals.bind(leases),
      };
    };
    const refuse = async (kind: WakeRefusalKind, fields?: Partial<WakeRefusal>): Promise<boolean> =>
      calls().refuseWake(refusalOf(row(kind), await versionOf(row(kind)), fields));
    const refusedCount = async (): Promise<number> =>
      (await calls().countRefusedWork()).reduce((sum, { count }) => sum + count, 0);

    for (const [kind, fields] of WORK)
      it(`${kind}: ${JSON.stringify(fields)} counts until it is refused; a refusal of any other kind hides nothing`, async () => {
        await planted(fields);
        for (const other of Object.values(WakeRefusalKind)) {
          const found = rowsOf(treeOf("tree-1"))[other];
          if (other === kind || found === undefined) continue;
          const version = await calls().wakeVersionOf(found);
          if (version !== undefined) await calls().refuseWake(refusalOf(found, version));
        }
        expect(await demand()).toBe(1);
        expect(await refuse(kind)).toBe(true);
        expect(await demand()).toBe(0);
      });

    it("a pause whose expiry was refused is still counted for its reminder", async () => {
      await planted(at({ expiry: "due", reminder: "due" }));
      await refuse(WakeRefusalKind.Expiry);
      expect(await demand()).toBe(1);
    });

    it("an erasure that could not be finished rests until its next attempt", async () => {
      const { leases } = world.stores;
      await leases.openErasure({
        jobId: "job-1",
        selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
        options: "{}",
      });
      const job = { kind: WakeRefusalKind.Erasure, tenantId: "default", rowId: "job-1" };
      expect(await demand()).toBe(1);
      const version = await versionOf(job);
      const refusal = { rootExecutionId: "", reason: WakeRefusalReason.Blocked };
      expect(await calls().refuseWake(refusalOf(job, version, refusal))).toBe(true);
      expect(await demand()).toBe(0);

      const claimed = await leases.claimErasure("job-1", seconds(30));
      await world.clock.advance(seconds(30));
      // a runner took it since: it is work again
      expect(await demand()).toBe(1);
      expect(await calls().wakeVersionOf(job)).not.toBe(version);
      await calls().refuseWake(refusalOf(job, await versionOf(job), refusal));
      if (claimed === undefined) throw new Error("the erasure was not claimed");
      await leases.cancelErasure("job-1");
      expect(await calls().wakeVersionOf(job)).toBeUndefined();
      expect(await calls().sweepWakeRefusals()).toBe(0);
    });

    it("a refusal of one build hides the row from that build's pool alone, and each build keeps its own", async () => {
      await planted(QUEUED);
      const [old, next] = [
        await registered(world.stores, "build-a"),
        await registered(world.stores, "build-b"),
      ];
      await refuse(WakeRefusalKind.QueuedRoot, { build: old });
      expect(await demand({ primaryBuildId: "build-a" })).toBe(0);
      expect(await demand({ primaryBuildId: "build-b" })).toBe(1);
      expect(await demand()).toBe(1);
      await refuse(WakeRefusalKind.QueuedRoot, { build: next });
      expect(await demand({ primaryBuildId: "build-a" })).toBe(0);
      expect(await demand({ primaryBuildId: "build-b" })).toBe(0);
      // a row that two builds refused is one piece of work
      expect(await calls().countRefusedWork()).toEqual([
        { kind: WakeRefusalKind.QueuedRoot, reason: WakeRefusalReason.Incompatible, count: 1 },
      ]);
    });

    it("a refusal of a canary's build hides the row from the canary's pool", async () => {
      await planted({ ...RUNNING, build: "build-a" });
      const build = await registered(world.stores, "build-a");
      expect(await demand({ buildId: "build-a" })).toBe(1);
      await refuse(WakeRefusalKind.Root, { build });
      expect(await demand({ buildId: "build-a" })).toBe(0);
    });

    it("a refusal under another rank hides nothing: an activated build may take what it could not", async () => {
      await planted(RUNNING);
      const { buildId, buildSequence } = await registered(world.stores, "build-a");
      const build = { buildId, buildSequence: buildSequence + 1 };
      await refuse(WakeRefusalKind.Root, { build });
      expect(await demand({ primaryBuildId: "build-a" })).toBe(1);
    });

    it("a row somebody moved counts again, and a slow worker's refusal of what it was writes nothing", async () => {
      await planted(RUNNING);
      const seen = await versionOf(row(WakeRefusalKind.Root));
      await refuse(WakeRefusalKind.Root);
      const { leases } = world.stores;
      const lease = await leases.acquire("default", "tree-1", seconds(30));
      if (lease === undefined) throw new Error("no lease");
      await leases.release(lease);
      expect(await demand()).toBe(1);
      expect(await calls().refuseWake(refusalOf(row(WakeRefusalKind.Root), seen))).toBe(false);
      expect(await demand()).toBe(1);
      expect(await refusedCount()).toBe(0);
    });

    it("the wait doubles with each refusal of one version up to its limit, and one that still hides is left as it is", async () => {
      await planted(RUNNING);
      const waits: number[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await refuse(WakeRefusalKind.Root, { wait: GROWING });
        let waited = 0;
        while ((await demand()) === 0) {
          await world.clock.advance(seconds(30));
          waited += 30;
          // half a minute later it still hides, or its time has come: asked again only in the first case
          if ((await demand()) === 0) await refuse(WakeRefusalKind.Root, { wait: GROWING });
        }
        waits.push(waited);
      }
      expect(waits).toEqual([60, 120, 180, 180]);
    });

    it("the attempts go on over the refuser's own claim, and its wait is kept", async () => {
      await planted(RUNNING);
      const { leases } = world.stores;
      const tried = async (): Promise<void> => {
        const versionBefore = await versionOf(row(WakeRefusalKind.Root));
        const lease = await leases.acquire("default", "tree-1", seconds(30));
        if (lease === undefined) throw new Error("no lease");
        await refuse(WakeRefusalKind.Root, { versionBefore, wait: GROWING });
        await leases.release(lease);
      };
      await tried();
      await world.clock.advance(seconds(30));
      // tried again within the wait: hidden as before, and no longer than before
      await tried();
      expect(await demand()).toBe(0);
      await world.clock.advance(seconds(30));
      expect(await demand()).toBe(1);
      await tried();
      await world.clock.advance(seconds(90));
      expect(await demand()).toBe(0);
      await world.clock.advance(seconds(30));
      expect(await demand()).toBe(1);
    });

    it("the refused work is told by kind and reason until its next attempt", async () => {
      await planted({ ...at({ expiry: "due", reminder: "none" }), isErased: false });
      const wait = { first: minutes(1), most: minutes(1) };
      await refuse(WakeRefusalKind.Expiry, { reason: WakeRefusalReason.Blocked, wait });
      expect(await calls().countRefusedWork()).toEqual([
        { kind: WakeRefusalKind.Expiry, reason: WakeRefusalReason.Blocked, count: 1 },
      ]);
      await world.clock.advance(minutes(1));
      expect(await calls().countRefusedWork()).toEqual([]);
    });

    it("a claim takes a refused root, and a lease of a refused tree is given", async () => {
      await planted(QUEUED);
      await refuse(WakeRefusalKind.QueuedRoot);
      const { rootQueue, leases } = world.stores;
      expect((await rootQueue.claimNextQueued())?.executionId).toBe("tree-1");
      expect(await leases.acquire("default", "tree-1", seconds(30))).toBeDefined();
    });

    it("the sweep removes the refusals of a build nobody lists and of a row that moved on, and no other", async () => {
      await planted({ ...RUNNING, rootRow: "queued" });
      const { leases, rootQueue } = world.stores;
      await refuse(WakeRefusalKind.QueuedRoot);
      await refuse(WakeRefusalKind.Root, { build: await registered(world.stores, "build-a") });
      expect(await calls().sweepWakeRefusals()).toBe(0);
      await refuse(WakeRefusalKind.Root, { build: { buildId: "gone", buildSequence: 1 } });
      expect(await calls().sweepWakeRefusals()).toBe(1);
      const lease = await leases.acquire("default", "tree-1", seconds(30));
      if (lease === undefined) throw new Error("no lease");
      expect(await calls().sweepWakeRefusals()).toBe(1);
      await rootQueue.claimNextQueued();
      // a claimed row is the same work until it ends
      expect(await calls().sweepWakeRefusals()).toBe(0);
    });

    it("a tree's refusals go when its lease is retired and when it is erased", async () => {
      const { leases } = world.stores;
      await planted({ ...RUNNING, rootRow: "queued" });
      const isLeft = async (): Promise<boolean> => (await refusedCount()) > 0;
      await refuse(WakeRefusalKind.QueuedRoot);
      expect(await isLeft()).toBe(true);
      const lease = await leases.acquire("default", "tree-1", seconds(30));
      if (lease === undefined) throw new Error("no lease");
      await leases.retire(lease);
      expect(await isLeft()).toBe(false);

      await refuse(WakeRefusalKind.QueuedRoot);
      expect(await isLeft()).toBe(true);
      await leases.markErased({ tenantId: "default", rootExecutionId: "tree-1" });
      expect(await isLeft()).toBe(false);
    });

    it("a tree's refusals go with the lease row of an ended tree", async () => {
      const { leases } = world.stores;
      await planted({ ...RUNNING, rootRow: "queued" });
      await refuse(WakeRefusalKind.QueuedRoot);
      const cutoff = new Date(world.clock.now().getTime() + 1);
      const gone = await leases.deleteEndedTreeMetadataBefore(cutoff, 10, () =>
        Promise.resolve(true),
      );
      expect(gone).toHaveLength(1);
      expect(await refusedCount()).toBe(0);
    });
  });
}
