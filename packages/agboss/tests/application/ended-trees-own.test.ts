/**
 * #1689: two applications may share a lease store and nothing else. The sweep of one ends and collects only the trees it can prove
 * were its own — by the build identity in its own records — or that nothing ever ran under; any other row stays and is counted.
 * Judged by the application's own rule (`retentionSourcesOf`), on both core stores.
 */
import { describe, expect, it, vi } from "vitest";
import type { AssembledApplication } from "../../src/application/assemble.js";
import { retentionSourcesOf } from "../../src/application/retention-sources.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import {
  endedTreeExpiries,
  type EndedTreeSources,
} from "../../src/infrastructure/ended-tree-gc.js";
import type { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease-contract.js";
import type { ExecutionRecordRepository } from "../../src/infrastructure/execution-record-contract.js";
import { removeExpired, type SweptRows } from "../../src/infrastructure/retention-sweep.js";
import type { ProbedTree } from "../../src/infrastructure/tree-data-probe.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import type { ErasureContractTarget } from "../../src/testing/contracts/index.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { instanceContextOf } from "../../src/testing/contracts/instance-context.js";
import { TENANT, OWNER, emptyTree } from "../../src/testing/contracts/tree-data-probe-world.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { sqliteErasureTarget } from "../infrastructure/contracts/erasure-world.js";
import { inMemoryProbeTarget } from "../infrastructure/contracts/in-memory-probe-world.js";

const LEASES = "the metadata of ended trees";
const FENCES = "the fence rows of ended trees";

/** One application over the shared leases: its own records, and what its sweep does. */
interface Swept {
  readonly records: ExecutionRecordRepository;
  readonly endedTrees: EndedTreeSources;
  /** The trees its file store holds data of. */
  readonly held: Set<string>;
  readonly sweep: () => Promise<readonly SweptRows[]>;
  readonly ran: (root: string) => Promise<void>;
  readonly isKnown: (root: string) => Promise<boolean>;
}

function applicationOver(
  name: string,
  world: Case,
  { leases, records }: { leases: ExecutionLeaseRepository; records: ExecutionRecordRepository },
): Swept {
  const { clock } = world;
  const { endedTrees } = retentionSourcesOf(
    asFixture<Infrastructure>({
      ...{ records, executionLeases: leases, clock, checkpointer: {} },
      // no root of these trees waits in the queue
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
      ...{ a2aFiles: {}, a2aTasks: {} },
    }),
    asFixture<AssembledApplication>({
      ...{ name, workflows: [], endpoints: [], schedules: [], componentOptions: new Map() },
      ...{ auditLogRetention: hours(24), ledgerEntryRetention: hours(24) },
      pauseRecordRetention: hours(24),
    }),
  );
  if (endedTrees === undefined) throw new Error("the application sweeps ended trees");
  // the only payload store of the double: what it holds, a test says
  const held = new Set<string>();
  const files = {
    holdsDataOf: ({ rootExecutionId }: ProbedTree) => Promise.resolve(held.has(rootExecutionId)),
  };
  const own = { ...endedTrees, stores: { files } };
  const expiries = endedTreeExpiries({ endedTrees: own });
  return {
    records,
    held,
    endedTrees: own,
    sweep: () =>
      removeExpired(asFixture<Parameters<typeof removeExpired>[0]>({ clock, expiries }), (text) => {
        throw new Error(text);
      }),
    ran: async (rootExecutionId) => {
      const build = { buildId: `build-of-${name}`, snapshotHash: "s", buildSequence: 1 };
      await records.builds.stampExecution({
        ...{ tenantId: TENANT, rootExecutionId, application: name, build },
      });
    },
    isKnown: async (root) => (await records.builds.executionBuild(TENANT, root)) !== undefined,
  };
}

const of = (swept: readonly SweptRows[], what: string): SweptRows | undefined =>
  swept.find((rows) => rows.what === what);

const TARGETS: readonly (readonly [string, () => ErasureContractTarget])[] = [
  ["in-memory", inMemoryProbeTarget],
  ["SQLite", sqliteErasureTarget],
];

describe.each(TARGETS)("#1689 the ended trees of an application, %s", (_name, target) => {
  /** Two applications on one lease store, each with records of its own. */
  const inShared = (
    body: (at: {
      ours: Swept;
      theirs: Swept;
      world: Case;
      leases: ExecutionLeaseRepository;
    }) => Promise<void>,
  ): Promise<void> =>
    inWorld(target(), async (world) => {
      const { leases, records } = world.world.stores;
      const other = await target().world(instanceContextOf(world.clock, "instance-2"));
      if (records === undefined || other.stores.records === undefined)
        throw new Error("no records");
      try {
        await body({
          ...{ world, leases },
          ours: applicationOver("ours", world, { leases, records }),
          theirs: applicationOver("theirs", world, { leases, records: other.stores.records }),
        });
      } finally {
        await other.close?.();
      }
    });
  const gone = (leases: ExecutionLeaseRepository, executionId: string) =>
    leases.treeGoneOf({ tenantId: TENANT, executionId });

  it("a waiting tree of another application keeps its lease and is counted, not ended; its own application takes it on", () =>
    inShared(async ({ ours, theirs, world, leases }) => {
      await emptyTree(leases, "waits", "thread-1");
      await theirs.ran("waits");
      await world.clock.advance(days(400));

      expect(of(await ours.sweep(), LEASES)).toEqual({ what: LEASES, removed: 0, notOurs: 1 });
      expect((await leases.acquire(TENANT, "waits", seconds(30)))?.token).toBe(2);
    }));

  it("the fence row of another application's ended tree stays whatever our stores hold, and goes by its own sweep", () =>
    inShared(async ({ ours, theirs, world, leases }) => {
      await emptyTree(leases, "ended", "thread-1");
      await theirs.ran("ended");
      await world.clock.advance(days(3));
      // their own look removes the lease row; the fence row is due a horizon later
      await theirs.endedTrees.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, () =>
        Promise.resolve(true),
      );
      await world.clock.advance(days(3));

      expect(of(await ours.sweep(), FENCES)).toEqual({ what: FENCES, removed: 0, notOurs: 1 });
      expect(await gone(leases, "ended")).toBeUndefined();

      expect(of(await theirs.sweep(), FENCES)).toEqual({ what: FENCES, removed: 1 });
      expect(await gone(leases, "ended")).toBe(TreeGone.Collected);
      expect(await theirs.isKnown("ended")).toBe(false);
    }));

  it("our own tree with no record left goes: the lease row, then the fence row, and the build identity last", () =>
    inShared(async ({ ours, world, leases }) => {
      await emptyTree(leases, "own", "thread-1");
      await ours.ran("own");
      ours.held.add("own");
      await world.clock.advance(days(3));
      const first = await ours.sweep();
      expect(of(first, LEASES)).toEqual({ what: LEASES, removed: 1 });
      expect(of(first, FENCES)).toEqual({ what: FENCES, removed: 0 });
      expect(await ours.isKnown("own")).toBe(true);

      ours.held.clear();
      await world.clock.advance(days(3));

      expect(of(await ours.sweep(), FENCES)).toEqual({ what: FENCES, removed: 1 });
      expect(await gone(leases, "own")).toBe(TreeGone.Collected);
      expect(await ours.isKnown("own")).toBe(false);
    }));

  it("a sweep that dies before it forgets the build is finished by the next look; the build of a tree that is still there stays", () =>
    inShared(async ({ ours, world, leases }) => {
      for (const root of ["cut", "lives"]) {
        await emptyTree(leases, root, `thread-of-${root}`);
        await ours.ran(root);
      }
      await world.clock.advance(days(3));
      const cut = (tree: { readonly rootExecutionId: string }) =>
        Promise.resolve(tree.rootExecutionId === "cut");
      await leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, cut);
      const lease = await leases.acquire(TENANT, "lives", days(30));
      expect(lease).toBeDefined();
      await world.clock.advance(days(3));
      await leases.deleteCollectableFencesBefore?.(world.clock.now(), 10, (trees) =>
        Promise.resolve(trees.map(() => false)),
      );
      expect(await gone(leases, "cut")).toBe(TreeGone.Collected);
      expect(await ours.isKnown("cut")).toBe(true);

      await ours.sweep();

      expect(await ours.isKnown("cut")).toBe(false);
      expect(await ours.isKnown("lives")).toBe(true);
    }));

  it("an id closed as unused goes by any application's sweep; a run another application accepted and has not taken yet does not", () =>
    inShared(async ({ ours, world, leases }) => {
      for (const [executionId, threadId] of [
        ["closed", "thread-1"],
        ["accepted", "thread-2"],
      ] as const)
        await leases.claimExecutionId({
          ...{ tenantId: TENANT, executionId, rootExecutionId: executionId },
          ...{ ownerId: OWNER, threadId },
        });
      await leases.closeUnusedExecutionId?.({ tenantId: TENANT, executionId: "closed" });
      await world.clock.advance(days(400));

      expect(of(await ours.sweep(), FENCES)).toEqual({ what: FENCES, removed: 1 });
      expect(await gone(leases, "closed")).toBe(TreeGone.Collected);
      expect(await gone(leases, "accepted")).toBeUndefined();
      expect((await leases.acquire(TENANT, "accepted", seconds(30)))?.token).toBe(1);
    }));

  it("an erased tree loses its build identity to the erasure and keeps its fence row: the row is no candidate, so nothing needs the proof", () =>
    inShared(async ({ ours, world, leases }) => {
      await emptyTree(leases, "erased", "thread-1");
      await ours.ran("erased");
      await leases.markErased({ tenantId: TENANT, rootExecutionId: "erased" });
      await ours.records.builds.forgetExecutionBuilds([
        { tenantId: TENANT, rootExecutionId: "erased" },
      ]);
      await world.clock.advance(days(400));

      const swept = await ours.sweep();
      expect(of(swept, LEASES)?.notOurs).toBeUndefined();
      expect(of(swept, FENCES)).toEqual({ what: FENCES, removed: 0 });
      expect(await gone(leases, "erased")).toBe(TreeGone.Erased);
    }));

  it("a look past its budget asks nothing about builds left behind: the next one does", () =>
    inShared(async ({ ours, world }) => {
      const fences = endedTreeExpiries({ endedTrees: ours.endedTrees }).find(
        ({ what }) => what === FENCES,
      );
      const asked = vi.spyOn(ours.records.builds, "unrecordedBuilds");

      await fences?.remove?.(world.clock.now(), () => true);
      expect(asked).not.toHaveBeenCalled();

      await fences?.remove?.(world.clock.now(), () => false);
      expect(asked).toHaveBeenCalledTimes(1);
    }));

  it("the count is of one look, and starts again at the next", () =>
    inShared(async ({ ours, theirs, world, leases }) => {
      for (const root of ["a", "b", "c"]) {
        await emptyTree(leases, root, `thread-of-${root}`);
        await theirs.ran(root);
      }
      await world.clock.advance(days(3));
      expect(of(await ours.sweep(), LEASES)?.notOurs).toBe(3);
      expect(of(await ours.sweep(), LEASES)?.notOurs).toBe(3);
    }));
});
