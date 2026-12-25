import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { inWorld, type Case } from "./erasure-world.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";

/**
 * `BuildStore.sweepSnapshots` beside the queues of the same backend: a root or a child that waits, or is claimed and not ended,
 * names the snapshot of the build that queued it. A build that never met that snapshot reads it to tell whether it may claim
 * the row, so the sweep keeps it until the row has ended — whether or not an instance of the queuing build is alive. Run on the
 * stores of the set's erasure target, the one place a set gives its records and its queues over one backing store.
 */

const APP = "queued-snapshot-application";
const NAMED = "snapshot-named";
const UNNAMED = "snapshot-unnamed";

/** One case: its name, the store it needs beside the records, its body. */
export interface SnapshotSweepCase {
  readonly name: string;
  readonly needs: "rootQueue" | "childQueue";
  /** Whether the case holds a sweep open: a world says how (`snapshotSweep`), or declines it with the reason. */
  readonly holdsSweep?: boolean;
  readonly run: (world: Case) => Promise<void>;
}

/** A store the case needs; a case without it was skipped before. */
function storeOf<TKey extends keyof ErasureStores>(
  world: Case,
  key: TKey,
): NonNullable<ErasureStores[TKey]> {
  const store = world.world.stores[key];
  if (store === undefined) throw new Error(`the world has no ${key}`);
  return store;
}

/** The snapshot of the build that queues, as it saves it again. */
const SNAPSHOT = {
  application: APP,
  snapshotHash: NAMED,
  snapshotFormatVersion: 2,
  payload: JSON.stringify({ snapshotHash: NAMED }),
};

/** Registers two builds with no instance alive: the snapshots `NAMED` and `UNNAMED`. */
async function twoBuilds(world: Case): Promise<void> {
  for (const snapshotHash of [NAMED, UNNAMED])
    await storeOf(world, "records").builds.registerBuild({
      application: APP,
      buildId: `build-of-${snapshotHash}`,
      snapshotHash,
      snapshotFormatVersion: 2,
      payload: JSON.stringify({ snapshotHash }),
      workflowConfigs: {},
    });
}

/** The snapshots a sweep leaves, an hour after everything: no build registered or beat since. */
async function leftAfterSweep(world: Case): Promise<readonly string[]> {
  const { builds } = storeOf(world, "records");
  await builds.sweepSnapshots(APP, world.clock.now().getTime() + 3_600_000);
  return (await builds.listSnapshots(APP)).map((one) => one.snapshotHash);
}

const KEPT =
  "the sweep keeps the snapshot of the build that queued it, and removes the one nothing names";
const GONE = "the sweep removes a snapshot only an ended row names";

/** A root queued, then its snapshot ensured: the order of `app.enqueue`. */
async function queuedAndEnsured(world: Case, executionId: string): Promise<void> {
  const root = queuedRoot(executionId, { snapshotHash: NAMED, buildSequence: 1 });
  await storeOf(world, "rootQueue").enqueue(root);
  await storeOf(world, "records").builds.ensureSnapshot(SNAPSHOT);
}

const CASES: readonly SnapshotSweepCase[] = [
  {
    name: "a root that waits, then is claimed, and is over",
    needs: "rootQueue",
    run: async (world) => {
      const queue = storeOf(world, "rootQueue");
      await twoBuilds(world);
      await queue.enqueue(queuedRoot("r-1", { snapshotHash: NAMED, buildSequence: 1 }));
      await queue.enqueue(queuedRoot("r-unstamped", { threadId: "thread-2" }));

      expect(await leftAfterSweep(world), `queued: ${KEPT}`).toEqual([NAMED]);

      // parked by a pause (#1890): it may be queued again
      await queue.parkByTenantIdAndExecutionId("default", "r-1");
      expect(await leftAfterSweep(world), `parked: ${KEPT}`).toEqual([NAMED]);
      await queue.unparkByTenantIdAndExecutionId("default", "r-1");

      // both rows claimed: whichever is first, the stamped one is among them
      await queue.claimNextQueued();
      await queue.claimNextQueued();
      expect(await leftAfterSweep(world), `claimed: ${KEPT}`).toEqual([NAMED]);

      expect(
        await queue.completeByTenantIdAndExecutionId(
          "default",
          "r-1",
          ExecutionRecordStatus.Answered,
        ),
      ).toBe(true);
      expect(await leftAfterSweep(world), `ended: ${GONE}`).toEqual([]);
    },
  },
  {
    name: "a child that waits, then is claimed, and is over",
    needs: "childQueue",
    run: async (world) => {
      const queue = storeOf(world, "childQueue");
      await twoBuilds(world);
      await queue.saveIfAbsent(
        queuedChild("c-1", {
          buildId: `build-of-${NAMED}`,
          snapshotHash: NAMED,
          buildSequence: 1,
          entryKey: "items-workflow:items-workflow:launch",
        }),
      );

      expect(await leftAfterSweep(world), `queued: ${KEPT}`).toEqual([NAMED]);

      await queue.claimFirstByStatusQueuedOrderByDepthDesc();
      expect(await leftAfterSweep(world), `claimed: ${KEPT}`).toEqual([NAMED]);

      await queue.deleteAllByTenantIdAndRootExecutionId("default", "root-1");
      expect(await leftAfterSweep(world), `removed: ${GONE}`).toEqual([]);
    },
  },
  {
    name: "ensureSnapshot saves a snapshot that is gone, once, and moves no rank",
    needs: "rootQueue",
    run: async (world) => {
      const { builds } = storeOf(world, "records");
      await twoBuilds(world);
      const ranks = await builds.listBuilds(APP);
      expect(await leftAfterSweep(world)).toEqual([]);

      await queuedAndEnsured(world, "r-1");
      await builds.ensureSnapshot({ ...SNAPSHOT, payload: "another" });

      const { snapshotHash, snapshotFormatVersion, payload } = SNAPSHOT;
      const saved = { snapshotHash, snapshotFormatVersion, payload };
      expect(await builds.listSnapshots(APP)).toEqual([saved]);
      expect(await builds.listBuilds(APP), "the ranks").toEqual(ranks);
      expect(await leftAfterSweep(world), `queued: ${KEPT}`).toEqual([NAMED]);
    },
  },
  {
    name: "a root queued while a sweep that has read the queues is not committed keeps its snapshot",
    needs: "rootQueue",
    holdsSweep: true,
    run: async (world) => {
      const { builds } = storeOf(world, "records");
      await twoBuilds(world);
      const since = world.clock.now().getTime() + 3_600_000;
      const { snapshotSweep } = world.world;
      if (snapshotSweep === undefined || "declined" in snapshotSweep)
        throw new Error(
          "the erasure target's world has records and a root queue and no snapshotSweep: give its hold, or { declined: why }",
        );
      const held = await snapshotSweep.hold(APP, since);

      const queued = queuedAndEnsured(world, "r-1");
      // either the call waits for the sweep, or it is over before the sweep commits
      await Promise.race([queued, held.blocked()]);
      await held.commit();
      await queued;

      const left = (await builds.listSnapshots(APP)).map((one) => one.snapshotHash);
      expect(left, "the snapshot of the queued root is stored after the sweep").toEqual([NAMED]);
    },
  },
];

/** The cases, each run on a new world of `target`; `skip` is called with the reason when the world lacks a store. */
export const snapshotSweepCases = (
  target: ErasureContractTarget,
): readonly {
  readonly name: string;
  readonly run: (skip: (reason: string) => void) => Promise<void>;
}[] =>
  CASES.map((one) => ({
    name: one.name,
    run: (skip) =>
      inWorld(target, async (world) => {
        const lacking = (["records", one.needs] as const).find(
          (key) => world.world.stores[key] === undefined,
        );
        const { snapshotSweep: sweep } = world.world;
        if (lacking !== undefined) skip(`the erasure target's world has no ${lacking}`);
        else if (one.holdsSweep === true && sweep !== undefined && "declined" in sweep)
          skip(`declined: ${sweep.declined}`);
        else await one.run(world);
      }),
  }));

/** Registers `snapshots of queued work (<name>)`: what the sweep of the snapshots keeps for the rows of the queues. */
export function snapshotSweepContract(target: ErasureContractTarget): void {
  describe(`snapshots of queued work (${target.name})`, () => {
    for (const one of snapshotSweepCases(target))
      it(one.name, async (context) => {
        await one.run((reason) => {
          context.skip(reason);
        });
      });
  });
}
