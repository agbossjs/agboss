/**
 * #1689: stores broken on purpose fail the contracts of the GC of fence rows, and the failure says what broke. A lease store
 * that collects too eagerly — never asking about the thread, ignoring what the stores answer, collecting erased and held trees —
 * a store whose probe says it holds nothing, a store without a probe, and fencing stores that let a write through when the
 * tree's lease row is gone.
 */
import { deleteInMemoryEndedTrees } from "../../../src/infrastructure/in-memory-ended-tree-gc.js";
import { markInMemoryFenceCollected } from "../../../src/infrastructure/in-memory-erasure-reach.js";
import { LEASE_ENDED_TREE_BOUND_CASES } from "../../../src/testing/contracts/execution-lease-ended-trees-bounds.cases.js";
import { describe, expect, it } from "vitest";
import { seconds } from "../../../src/units/index.js";
import { IdempotencyRunStatus } from "../../../src/infrastructure/fenced-effect.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import {
  InMemoryDatabase,
  treeKeyOf,
  treeOfKey,
} from "../../../src/infrastructure/in-memory-database.js";
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import type { EffectKey } from "../../../src/infrastructure/fenced-effect.repository.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import {
  fenceGcBlockersOf,
  type HoldsDataOfEach,
} from "../../../src/infrastructure/tree-data-probe.js";
import { fenceRowsExpiry } from "../../../src/infrastructure/ended-tree-gc.js";
import { SILENT_LOG, type FrameworkLog } from "../../../src/infrastructure/logger.js";
import { TEST_START, VirtualClock } from "../../../src/testing/clock.js";
import type { ContractCase } from "../../../src/testing/contracts/define.js";
import type { ErasureStores } from "../../../src/testing/contracts/erasure-data.js";
import { collect } from "../../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import { LEASE_FENCE_GC_CASES } from "../../../src/testing/contracts/execution-lease-fence-gc-races.cases.js";
import type { FencedEffectTarget } from "../../../src/testing/contracts/fenced-effect-data.js";
import { instanceContextOf } from "../../../src/testing/contracts/instance-context.js";
import {
  fencedEffectLateWriteCases,
  outboundLateWriteCases,
} from "../../../src/testing/contracts/late-write-after-gc.cases.js";
import type { OutboundCallTarget } from "../../../src/testing/contracts/outbound-call-data.js";
import { sqliteErasureTarget } from "../../infrastructure/contracts/erasure-world.js";
import { inMemoryFencedEffects } from "../../infrastructure/contracts/fenced-effect-stores.js";
import { inMemoryOutboundCalls } from "../../infrastructure/contracts/outbound-call-stores.js";
import type { InstanceSeam } from "../../infrastructure/contracts/store-kinds.js";
import { inMemoryProbeTarget } from "../../infrastructure/contracts/in-memory-probe-world.js";
import { broken, failuresOf, overriding } from "./broken-stores.js";

const LOCATOR_BY_OWNER = "thread locator: eraseData by owner ";

const failedLocatorByOwner = (failures: ReadonlyMap<string, string>): string | undefined =>
  [...failures].find(([name]) => name.includes(LOCATOR_BY_OWNER))?.[1];

/** The lease store's GC that never asks about the thread: it drops a thread's last locator. */
const threadBlind = (stores: ErasureStores): ErasureStores => {
  const leases = stores.leases;
  const real = (cutoff: Date, limit: number, holds: HoldsDataOfEach) =>
    leases.deleteCollectableFencesBefore?.(cutoff, limit, holds) ?? Promise.resolve([]);
  return {
    ...stores,
    leases: overriding(
      stores.leases,
      "deleteCollectableFencesBefore",
      (cutoff: Date, limit: number, holds: HoldsDataOfEach) =>
        real(cutoff, limit, (trees) =>
          holds(trees.map((tree) => ({ ...tree, threadId: undefined }))),
        ),
    ),
  };
};

/** The lease store's GC that ignores the stores' answers. */
const deaf = (stores: ErasureStores): ErasureStores => {
  const leases = stores.leases;
  const real = (cutoff: Date, limit: number, holds: HoldsDataOfEach) =>
    leases.deleteCollectableFencesBefore?.(cutoff, limit, holds) ?? Promise.resolve([]);
  return {
    ...stores,
    leases: overriding(
      stores.leases,
      "deleteCollectableFencesBefore",
      (cutoff: Date, limit: number) =>
        real(cutoff, limit, (trees) => Promise.resolve(trees.map(() => false))),
    ),
  };
};

/** A root queue whose probe says it holds nothing. */
const forgetfulQueue = (stores: ErasureStores): ErasureStores =>
  stores.rootQueue === undefined
    ? stores
    : {
        ...stores,
        rootQueue: overriding(stores.rootQueue, "holdsDataOf", () => Promise.resolve(false)),
      };

/** A root queue without a probe. */
const probelessQueue = (stores: ErasureStores): ErasureStores =>
  stores.rootQueue === undefined
    ? stores
    : { ...stores, rootQueue: overriding(stores.rootQueue, "holdsDataOf", undefined) };

describe("#1689: a GC of fence rows broken on purpose fails the tree data probe contract", () => {
  for (const target of [inMemoryProbeTarget(), sqliteErasureTarget()]) {
    it(`${target.name}: a lease store that never asks about the thread drops the lonely thread's locator — an owner's erasure then misses its queued root`, async () => {
      const failure = failedLocatorByOwner(await failuresOf(broken(target, threadBlind)));
      // the rows the erasure acted on differ (the queued root of the lonely thread is missed)
      expect(failure).toMatch(/deeply equal/);
    });

    it(`${target.name}: a lease store that ignores the stores' answers fails the thread locator`, async () => {
      expect(failedLocatorByOwner(await failuresOf(broken(target, deaf)))).toBeDefined();
    });

    it(`${target.name}: a store whose probe says it holds nothing fails the planted-tree case and the thread locator`, async () => {
      const failures = await failuresOf(broken(target, forgetfulQueue));
      expect([...failures.keys()].some((name) => name.includes("every store that can hold"))).toBe(
        true,
      );
      expect(failedLocatorByOwner(failures)).toBeDefined();
    });

    it(`${target.name}: a store without a probe is named, and blocks the GC`, async () => {
      const failures = await failuresOf(broken(target, probelessQueue));
      expect([...failures.values()].join("\n")).toMatch(/rootQueue \(\w+\) has no holdsDataOf/);
    });
  }
});

describe("#1689: a store without a probe stops the whole GC, said once", () => {
  it("fenceRowsExpiry removes nothing, never asks the lease store, and warns once naming the store", async () => {
    const warnings: string[] = [];
    const log: FrameworkLog = {
      ...SILENT_LOG,
      warn: (code, message) => {
        warnings.push(`${code}: ${message}`);
      },
    };
    let asked = 0;
    const leases = {
      deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
      deleteCollectableFencesBefore: () => {
        asked += 1;
        return Promise.resolve([]);
      },
    };
    const probing = { holdsDataOf: () => Promise.resolve(false) };
    class CustomStore {
      readonly kind = "custom";
    }
    const stores = { records: probing, custom: new CustomStore() };
    expect(fenceGcBlockersOf(stores)).toEqual(["custom (CustomStore)"]);
    const expiry = fenceRowsExpiry({
      endedTrees: {
        leases,
        isEnded: () => Promise.resolve(true),
        isOwn: () => Promise.resolve(true),
        horizon: 0 as never,
        stores,
      },
      log,
    });

    expect(await expiry.remove?.(new Date(TEST_START))).toBe(0);
    expect(await expiry.remove?.(new Date(TEST_START))).toBe(0);

    expect(asked).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^retention\.fence-gc-blocked-by-store: .*custom \(CustomStore\)/);
  });
});

/** Two instances' bundles over one in-memory database, `wrap` applied to each. */
function instancesOf<TStore>(
  make: (seam: InstanceSeam) => TStore,
  wrap: (store: TStore, database: InMemoryDatabase) => TStore,
): { readonly clock: VirtualClock; readonly first: TStore; readonly second: TStore } {
  const clock = new VirtualClock(new Date(TEST_START));
  const database = new InMemoryDatabase();
  const seamOf = (id: string): InstanceSeam => ({
    ...instanceContextOf(clock, id),
    database,
    connection: () => {
      throw new Error("no connection");
    },
  });
  return {
    clock,
    first: wrap(make(seamOf("instance-1")), database),
    second: wrap(make(seamOf("instance-2")), database),
  };
}

const hasLeaseRow = (database: InMemoryDatabase, key: EffectKey): boolean =>
  database.executionLeases.has(treeKeyOf(key.tenantId, key.leaseExecutionId));

/** The cases' failures: each case run, its rejection kept. */
async function failedCases<TStore>(
  cases: readonly ContractCase<TStore>[],
  instances: () => {
    readonly clock: VirtualClock;
    readonly first: TStore;
    readonly second: TStore;
  },
): Promise<readonly string[]> {
  const failed: string[] = [];
  for (const one of cases)
    await one.run(instances()).catch(() => {
      failed.push(one.name);
    });
  return failed;
}

describe("#1689: fencing stores that let a write through on a missing lease row fail the late-write cases", () => {
  it("a fenced-effect store that runs the write when the tree's lease row is gone", async () => {
    const letThrough = (
      stores: FencedEffectTarget,
      database: InMemoryDatabase,
    ): FencedEffectTarget => ({
      ...stores,
      effects: overriding(
        stores.effects,
        "runOnce",
        async (key: EffectKey, work: () => unknown) => {
          if (hasLeaseRow(database, key)) return stores.effects.runOnce(key, work as never);
          await work();
          return { status: IdempotencyRunStatus.Ran, result: null, token: key.token };
        },
      ),
    });
    const cases = fencedEffectLateWriteCases().cases;

    expect(
      await failedCases(cases, () => instancesOf(inMemoryFencedEffects(false), letThrough)),
    ).toEqual(cases.filter((one) => one.name.includes("collected")).map((one) => one.name));
    // the real store passes them
    expect(
      await failedCases(cases, () => instancesOf(inMemoryFencedEffects(false), (stores) => stores)),
    ).toEqual([]);
  });

  it("an outbound-call store that records an intent when the tree's lease row is gone", async () => {
    const letThrough = (
      stores: OutboundCallTarget,
      database: InMemoryDatabase,
    ): OutboundCallTarget => ({
      ...stores,
      calls: overriding(stores.calls, "saveIfAbsent", (key: EffectKey, ...rest: unknown[]) =>
        hasLeaseRow(database, key)
          ? (stores.calls.saveIfAbsent as (...args: unknown[]) => Promise<boolean>)(key, ...rest)
          : Promise.resolve(true),
      ),
    });
    const cases = outboundLateWriteCases().cases;

    expect(await failedCases(cases, () => instancesOf(inMemoryOutboundCalls, letThrough))).toEqual(
      cases.filter((one) => one.name.includes("saveIfAbsent")).map((one) => one.name),
    );
    expect(
      await failedCases(cases, () => instancesOf(inMemoryOutboundCalls, (stores) => stores)),
    ).toEqual([]);
  });
});

describe("#1689: a lease store whose GC collects every stamped row fails the fence GC cases", () => {
  it("erased and held trees (P9), trees a store holds, the thread locator and the races", async () => {
    const eager = (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) =>
      overriding(store, "deleteCollectableFencesBefore", (cutoff: Date) => {
        const gone: ExecutionTree[] = [];
        for (const [key, row] of [...database.treeFences])
          if (row.leaseEndedAt !== undefined && row.leaseEndedAt < cutoff.getTime()) {
            database.treeFences.delete(key);
            gone.push(treeOfKey(key));
          }
        return Promise.resolve(gone);
      });
    const make = (seam: InstanceSeam) =>
      new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database);

    const failed = await failedCases(LEASE_FENCE_GC_CASES, () => instancesOf(make, eager));

    for (const fragment of [
      "P9",
      "still holds data",
      "thread locator: of two rows",
      "sibling row",
      "unfinished erasure",
    ])
      expect(
        failed.some((name) => name.includes(fragment)),
        fragment,
      ).toBe(true);
    expect(
      await failedCases(LEASE_FENCE_GC_CASES, () => instancesOf(make, (store) => store)),
    ).toEqual([]);
  });
});

describe("#1689 review: a token restart and a holder-blind fence are caught", () => {
  it("a lease store whose sweep keeps no last token lets a collected tree be taken again at token 1: the restart case fails", async () => {
    const forgetful = (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) => {
      const real = store.deleteEndedTreeMetadataBefore.bind(store);
      return overriding(
        store,
        "deleteEndedTreeMetadataBefore",
        async (
          ...args: Parameters<InMemoryExecutionLeaseRepository["deleteEndedTreeMetadataBefore"]>
        ) => {
          const gone = await real(...args);
          // the sabotage: the tree's end is forgotten, so nothing refuses the next take
          for (const tree of gone)
            database.treeEnds.delete(treeKeyOf(tree.tenantId, tree.rootExecutionId));
          return gone;
        },
      );
    };
    const make = (seam: InstanceSeam) =>
      new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database);

    const failed = await failedCases(LEASE_FENCE_GC_CASES, () => instancesOf(make, forgetful));

    expect(failed.some((name) => name.includes("#1689 restart"))).toBe(true);
    expect(failed.some((name) => name.includes("never taken again"))).toBe(true);
  });

  it("a fenced-effect store that compares the token alone lets another holder's key write: the holder case fails", async () => {
    const holderBlind = (stores: FencedEffectTarget): FencedEffectTarget => ({
      ...stores,
      effects: overriding(stores.effects, "runOnce", (key: EffectKey, work: () => unknown) => {
        const { holderInstanceId: _ignored, ...tokenOnly } = key;
        return stores.effects.runOnce(effectKeyForTesting(tokenOnly), work as never);
      }),
    });
    const cases = fencedEffectLateWriteCases().cases;

    expect(
      await failedCases(cases, () => instancesOf(inMemoryFencedEffects(false), holderBlind)),
    ).toEqual(cases.filter((one) => one.name.includes("another holder")).map((one) => one.name));
  });
});

describe("#1689 review: the probes' cost is bounded per tick", () => {
  it("a tree a store holds is asked about once per horizon, not at every look; a tree it does not hold is asked every time", async () => {
    const asked: string[] = [];
    const horizon = seconds(60);
    const leases = {
      deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
      deleteCollectableFencesBefore: async (
        _cutoff: Date,
        _limit: number,
        holds: HoldsDataOfEach,
      ) => {
        await holds(
          ["held", "free"].map((root) => ({
            tenantId: "default",
            rootExecutionId: root,
            executionIds: [],
          })),
        );
        return [];
      },
    };
    const store = {
      holdsDataOf: (tree: { readonly rootExecutionId: string }) => {
        asked.push(tree.rootExecutionId);
        return Promise.resolve(tree.rootExecutionId === "held");
      },
    };
    const expiry = fenceRowsExpiry({
      endedTrees: {
        leases,
        isEnded: () => Promise.resolve(true),
        isOwn: () => Promise.resolve(true),
        horizon,
        stores: { store },
      },
    });
    const start = new Date(TEST_START).getTime();

    await expiry.remove?.(new Date(start));
    await expiry.remove?.(new Date(start + seconds(10)));
    await expiry.remove?.(new Date(start + seconds(61)));

    expect(asked).toEqual(["held", "free", "free", "held", "free"]);
  });
});

describe("#1689 re-review: four lease stores the published contract let through are caught", () => {
  const make = (seam: InstanceSeam) =>
    new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database);
  type Sweep = Parameters<InMemoryExecutionLeaseRepository["deleteEndedTreeMetadataBefore"]>;
  type Collection = Parameters<InMemoryExecutionLeaseRepository["deleteCollectableFencesBefore"]>;
  const CASES = [...LEASE_ENDED_TREE_BOUND_CASES, ...LEASE_FENCE_GC_CASES];

  it("one that does not read the sibling row again at the removal: two sweeps take both rows of a thread that holds data", async () => {
    const siblingBlind = (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) => {
      const real = store.deleteCollectableFencesBefore.bind(store);
      return overriding(
        store,
        "deleteCollectableFencesBefore",
        async (...[cutoff, limit, holds, isOver]: Collection) => {
          // the removal sees the sibling the look saw: the rows that went meanwhile are shown to it, then gone again
          const shown = new Set<string>();
          const gone = await real(
            cutoff,
            limit,
            async (trees) => {
              const seen = new Map(database.treeFences);
              const answers = await holds(trees);
              for (const [key, row] of seen)
                if (!database.treeFences.has(key)) {
                  database.treeFences.set(key, row);
                  shown.add(key);
                }
              return answers;
            },
            isOver,
          );
          for (const key of shown) database.treeFences.delete(key);
          return gone;
        },
      );
    };

    expect(await failedCases(CASES, () => instancesOf(make, siblingBlind))).toEqual([
      expect.stringContaining("the sibling row the look relied on going before the removal"),
    ]);
  });

  it("one whose lease sweep keeps no cursor, and one that removes more than its limit", async () => {
    const sweeping =
      (changed: (limit: number) => { readonly limit: number; readonly cursor?: object }) =>
      (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) => {
        const kept = {};
        return overriding(
          store,
          "deleteEndedTreeMetadataBefore",
          (...[cutoff, limit, isEnded, isOver]: Sweep) =>
            deleteInMemoryEndedTrees(database, {
              ...{ cutoff, isEnded, isOver, cursor: kept },
              ...changed(limit),
            }),
        );
      };

    expect(
      await failedCases(CASES, () =>
        instancesOf(
          make,
          sweeping((limit) => ({ limit, cursor: {} })),
        ),
      ),
    ).toEqual([expect.stringContaining("goes on behind the trees it kept")]);
    expect(
      await failedCases(CASES, () =>
        instancesOf(
          make,
          sweeping(() => ({ limit: 1_000 })),
        ),
      ),
    ).toEqual([expect.stringContaining("at most `limit` leases an ask")]);
  });

  it("one that leaves its mark when a store fails", async () => {
    const markLeft = (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) => {
      const real = store.deleteCollectableFencesBefore.bind(store);
      return overriding(
        store,
        "deleteCollectableFencesBefore",
        async (...[cutoff, limit, holds, isOver]: Collection) => {
          let asked: Parameters<HoldsDataOfEach>[0] = [];
          const noted: HoldsDataOfEach = (trees) => {
            asked = trees;
            return holds(trees);
          };
          return real(cutoff, limit, noted, isOver).catch((error: unknown) => {
            for (const tree of asked) markInMemoryFenceCollected(database, tree, 1);
            throw error;
          });
        },
      );
    };

    const failed = await failedCases(CASES, () => instancesOf(make, markLeft));

    expect(failed).toContainEqual(
      expect.stringContaining("fails the ask and leaves no mark: the row stays"),
    );
  });

  it("one that reads the tree's executions before a claim it then lets write", async () => {
    // the ids as they were when the row was read: the ones claimed before the mark are missing in the question
    const idsBeforeLock = (store: InMemoryExecutionLeaseRepository) => {
      const real = store.deleteCollectableFencesBefore.bind(store);
      return overriding(
        store,
        "deleteCollectableFencesBefore",
        (...[cutoff, limit, holds, isOver]: Collection) =>
          new Promise((resolve) => setImmediate(resolve)).then(() =>
            real(
              cutoff,
              limit,
              (trees) =>
                holds(
                  trees.map((tree) => ({
                    ...tree,
                    executionIds: tree.executionIds.filter((id) => !id.endsWith("/late")),
                  })),
                ),
              isOver,
            ),
          ),
      );
    };

    expect(await failedCases(CASES, () => instancesOf(make, idsBeforeLock))).toEqual([
      expect.stringContaining("a child claimed while its tree is collected"),
    ]);
  });

  it("one that never lifts the mark of a sweep that died, and one whose lifted mark comes back at the same moment", async () => {
    // as a store with random or timeless marks: nobody can tell a dead sweep's
    const neverStale = (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) => {
      const real = store.deleteCollectableFencesBefore.bind(store);
      return overriding(store, "deleteCollectableFencesBefore", async (...ask: Collection) => {
        const marks = [...database.treeEnds].filter(([, end]) => (end.collectedBy ?? 0) > 0);
        const gone = await real(...ask);
        for (const [key, end] of marks)
          if (database.treeEnds.get(key)?.collectedBy === -(end.collectedBy ?? 0))
            database.treeEnds.set(key, end);
        return gone;
      });
    };
    // a lift that forgets the mark: the next one may be the same
    const forgetful = (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) => {
      const set = database.treeEnds.set.bind(database.treeEnds);
      database.treeEnds.set = (key, end) =>
        set(key, (end.collectedBy ?? 0) < 0 ? { endedToken: end.endedToken } : end);
      return store;
    };

    expect(await failedCases(CASES, () => instancesOf(make, neverStale))).toContainEqual(
      expect.stringContaining("the mark of a sweep that died before it settled is lifted"),
    );
    expect(await failedCases(CASES, () => instancesOf(make, forgetful))).toEqual([
      expect.stringContaining("on a clock that stands still a new mark is never one the tree had"),
    ]);
  });

  it("one whose claim writes the fence row again behind the removal", async () => {
    const rewriting = (store: InMemoryExecutionLeaseRepository, database: InMemoryDatabase) => {
      const real = store.claimExecutionId.bind(store);
      return overriding(
        store,
        "claimExecutionId",
        async (...[claim]: Parameters<typeof store.claimExecutionId>) => {
          const isNew = await real(claim);
          const { tenantId, rootExecutionId, ownerId, threadId } = claim;
          const key = treeKeyOf(tenantId, rootExecutionId ?? claim.executionId);
          if (ownerId !== undefined && !database.treeFences.has(key))
            database.treeFences.set(key, { ownerId, threadId });
          return isNew;
        },
      );
    };

    expect(await failedCases(CASES, () => instancesOf(make, rewriting))).toContainEqual(
      expect.stringContaining("a claim with the tree's keys while its fence row is removed"),
    );
  });

  it("one that never says that nothing ran under a closed id, and one that says it of every tree that never had a lease", async () => {
    const saying = (isUnused: boolean | undefined) => (store: InMemoryExecutionLeaseRepository) => {
      const real = store.deleteCollectableFencesBefore.bind(store);
      return overriding(
        store,
        "deleteCollectableFencesBefore",
        (...[cutoff, limit, holds, isOver]: Collection) =>
          real(
            cutoff,
            limit,
            (trees) => holds(trees.map((tree) => ({ ...tree, isUnused }))),
            isOver,
          ),
      );
    };

    expect(await failedCases(CASES, () => instancesOf(make, saying(undefined)))).toEqual([
      expect.stringContaining("closeUnusedExecutionId"),
    ]);
    expect(await failedCases(CASES, () => instancesOf(make, saying(true)))).not.toEqual([]);
  });

  it("the real store passes them", async () => {
    expect(await failedCases(CASES, () => instancesOf(make, (store) => store))).toEqual([]);
  });
});
