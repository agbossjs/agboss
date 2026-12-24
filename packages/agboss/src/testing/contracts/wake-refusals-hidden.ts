import { expect } from "vitest";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { definedOf } from "../../infrastructure/clock.js";
import {
  WakeRefusalKind,
  WakeRefusalReason,
  type WakeRow,
} from "../../infrastructure/wake-refusals.js";
import { minutes, seconds } from "../../units/index.js";
import { treeOf } from "./wake-demand-data.js";
import { plantTrees } from "./wake-demand-plant.js";
import { at, QUEUED, RUNNING, type RefusalCases } from "./wake-refusals-desk.js";
import { refusalOf, registered, rowsOf } from "./wake-refusals-plant.js";

/** The due notice of a planted tree. */
const noticeOf = (id: string): WakeRow =>
  definedOf(rowsOf(treeOf(id))[WakeRefusalKind.Notice], "a notice");

/** What a refusal hides (#786), from which pool, and how what waits and what is refused is told. */
export const HIDDEN_CASES: RefusalCases = {
  "a pause whose expiry was refused is still counted for its reminder": async (desk) => {
    await desk.planted(at({ expiry: "due", reminder: "due" }));
    await desk.refuse(WakeRefusalKind.Expiry);
    expect(await desk.demand()).toBe(1);
  },
  "an erasure that could not be finished rests until its next attempt": async (desk) => {
    const { leases } = desk.world.stores;
    await leases.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
      options: "{}",
    });
    const job = { kind: WakeRefusalKind.Erasure, tenantId: "default", rowId: "job-1" };
    expect(await desk.demand()).toBe(1);
    const version = await desk.versionOf(job);
    const refusal = { rootExecutionId: "", reason: WakeRefusalReason.Blocked };
    expect(await desk.leases.refuseWake(refusalOf(job, version, refusal))).toBe(true);
    expect(await desk.demand()).toBe(0);

    const claimed = await leases.claimErasure("job-1", seconds(30));
    await desk.world.clock.advance(seconds(30));
    // a runner took it since: it is work again
    expect(await desk.demand()).toBe(1);
    expect(await desk.leases.wakeVersionOf(job)).not.toBe(version);
    await desk.leases.refuseWake(refusalOf(job, await desk.versionOf(job), refusal));
    if (claimed === undefined) throw new Error("the erasure was not claimed");
    await leases.cancelErasure("job-1");
    expect(await desk.leases.wakeVersionOf(job)).toBeUndefined();
    expect(await desk.leases.sweepWakeRefusals()).toBe(0);
  },
  "a refusal of one build hides the row from that build's pool alone, and each build keeps its own":
    async (desk) => {
      await desk.planted(QUEUED);
      const [old, next] = [
        await registered(desk.world.stores, "build-a"),
        await registered(desk.world.stores, "build-b"),
      ];
      await desk.refuse(WakeRefusalKind.QueuedRoot, { build: old });
      expect(await desk.demand({ primaryBuildId: "build-a" })).toBe(0);
      expect(await desk.demand({ primaryBuildId: "build-b" })).toBe(1);
      expect(await desk.demand()).toBe(1);
      await desk.refuse(WakeRefusalKind.QueuedRoot, { build: next });
      expect(await desk.demand({ primaryBuildId: "build-a" })).toBe(0);
      expect(await desk.demand({ primaryBuildId: "build-b" })).toBe(0);
      // a row that two builds refused is one piece of work
      expect(await desk.leases.countRefusedWork()).toEqual([
        { kind: WakeRefusalKind.QueuedRoot, reason: WakeRefusalReason.Incompatible, count: 1 },
      ]);
    },
  "a refusal of a canary's build hides the row from the canary's pool": async (desk) => {
    await desk.planted({ ...RUNNING, build: "build-a" });
    const build = await registered(desk.world.stores, "build-a");
    expect(await desk.demand({ buildId: "build-a" })).toBe(1);
    await desk.refuse(WakeRefusalKind.Root, { build });
    expect(await desk.demand({ buildId: "build-a" })).toBe(0);
  },
  "a refusal under another rank hides nothing: an activated build may take what it could not":
    async (desk) => {
      await desk.planted(RUNNING);
      const { buildId, buildSequence } = await registered(desk.world.stores, "build-a");
      const build = { buildId, buildSequence: buildSequence + 1 };
      await desk.refuse(WakeRefusalKind.Root, { build });
      expect(await desk.demand({ primaryBuildId: "build-a" })).toBe(1);
    },
  "the refused work is told by kind and reason until its next attempt": async (desk) => {
    await desk.planted({ ...at({ expiry: "due", reminder: "none" }), isErased: false });
    const wait = { first: minutes(1), most: minutes(1) };
    await desk.refuse(WakeRefusalKind.Expiry, { reason: WakeRefusalReason.Blocked, wait });
    expect(await desk.leases.countRefusedWork()).toEqual([
      { kind: WakeRefusalKind.Expiry, reason: WakeRefusalReason.Blocked, count: 1 },
    ]);
    await desk.world.clock.advance(minutes(1));
    expect(await desk.leases.countRefusedWork()).toEqual([]);
  },
  "of two applications on one store each is listed its own notices, and a refusal of one's build hides nothing from the other's pool":
    async (desk) => {
      const { stores, clock } = desk.world;
      const fields = { ...at({ notice: "due" }), record: "running", lease: "held" } as const;
      const trees = [
        treeOf("tree-1", { ...fields, workflow: "order-workflow" }),
        treeOf("tree-2", { ...fields, workflow: "refund-workflow" }),
      ];
      await plantTrees(stores, trees, clock);
      const pools = [
        ["build-a", "order-workflow", "tree-1"],
        ["build-b", "refund-workflow", "tree-2"],
      ] as const;
      for (const [buildId, workflow, tree] of pools) {
        const build = await registered(stores, buildId);
        const query = { primaryBuildId: buildId, workflows: [workflow] };
        const { items } = await desk.leases.findWaitingRows(WakeRefusalKind.Notice, {
          query,
          limit: 10,
        });
        expect(items.map((row) => row.rootExecutionId)).toEqual([tree]);
        expect(await desk.demand(query)).toBe(1);
        // the other pool's notice, refused by this build: only this build is not woken for it
        const other = noticeOf(tree === "tree-1" ? "tree-2" : "tree-1");
        const refusal = refusalOf(other, await desk.versionOf(other), { build });
        expect(await desk.leases.refuseWake(refusal)).toBe(true);
      }
      for (const [primaryBuildId, workflow] of pools)
        expect(await desk.demand({ primaryBuildId, workflows: [workflow] })).toBe(1);
    },
  "the rows that wait are listed page by page in the order of their keys, each with its version; a refused one is not":
    async (desk) => {
      const trees = ["tree-3", "tree-1", "tree-2"].map((id) =>
        treeOf(id, {
          ...at({ notice: "due" }),
          record: "running",
          lease: "held",
          childRow: "queued",
        }),
      );
      await plantTrees(desk.world.stores, trees, desk.world.clock);
      for (const id of ["root-b", "root-a"])
        await plantTrees(desk.world.stores, [treeOf(id, QUEUED)], desk.world.clock);
      const kinds = [
        [WakeRefusalKind.QueuedRoot, ["root-a", "root-b"]],
        [WakeRefusalKind.QueuedChild, ["child-tree-1", "child-tree-2", "child-tree-3"]],
        [
          WakeRefusalKind.Notice,
          [1, 2, 3].map((n) => `pause-tree-${String(n)}:listener:listener-tree-${String(n)}`),
        ],
      ] as const;
      for (const [kind, ids] of kinds) {
        const listed = async (): Promise<readonly string[]> => {
          const found: string[] = [];
          let after: string | undefined;
          do {
            const page = await desk.leases.findWaitingRows(kind, { query: {}, limit: 2, after });
            expect(page.items.length).toBeLessThanOrEqual(2);
            for (const one of page.items) {
              expect(await desk.leases.wakeVersionOf(one)).toBe(one.version);
              found.push(one.rowId);
            }
            after = page.next;
          } while (after !== undefined);
          return found;
        };
        expect(await listed()).toEqual(ids);
        const [first] = (await desk.leases.findWaitingRows(kind, { query: {}, limit: 1 })).items;
        if (first === undefined) throw new Error(`nothing waits of ${kind}`);
        expect(await desk.leases.refuseWake(refusalOf(first, first.version))).toBe(true);
        expect(await listed()).toEqual(ids.slice(1));
      }
    },
};
