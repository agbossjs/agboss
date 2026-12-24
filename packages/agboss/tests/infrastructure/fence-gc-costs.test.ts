/**
 * #1689 (re-review, R1 and R4): what a look of the two sweeps costs. A store that has to read all it keeps reads it once for a
 * page of candidates, after every one of them is marked; the look's budget is read between candidates; a tree kept for good is
 * read by index, a bounded number of them a look; a page of held rows does not end the look for the ones behind it; and the
 * recovery of crashed executions waits for none of it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { endedTreesExpiry, fenceRowsExpiry } from "../../src/infrastructure/ended-tree-gc.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { startRecoverySweep } from "../../src/infrastructure/recovery.js";
import { drained } from "../../src/infrastructure/retention-drain.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { heldTreesOf, type ProbedTree } from "../../src/infrastructure/tree-data-probe.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { fileOf } from "../../src/testing/contracts/file-contract-support.js";
import { TENANT, emptyTree } from "../../src/testing/contracts/tree-data-probe-world.js";
import { days, hours } from "../../src/units/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";

const tree = (rootExecutionId: string, tenantId = "default"): ProbedTree => ({
  tenantId,
  rootExecutionId,
  executionIds: [rootExecutionId],
});
const NOTHING = { holdsDataOf: () => Promise.resolve(false) };

/** `count` ended trees, their leases swept: candidates of the GC. */
async function candidates({ world, clock }: Case, count: number): Promise<string[]> {
  const roots = Array.from({ length: count }, (_, at) => `tree-${String(at).padStart(4, "0")}`);
  for (const root of roots) await emptyTree(world.stores.leases, root, `thread-of-${root}`);
  await clock.advance(days(1));
  await world.stores.leases.deleteEndedTreeMetadataBefore(clock.now(), count, () =>
    Promise.resolve(true),
  );
  return roots;
}

const expiryOver = (leases: ExecutionLeaseRepository, stores: Record<string, object>) =>
  fenceRowsExpiry({
    endedTrees: {
      leases,
      isEnded: () => Promise.resolve(true),
      isOwn: () => Promise.resolve(true),
      horizon: hours(24),
      stores,
    },
  });

describe("#1689 R1: the stores are asked about a page of trees", () => {
  it("a store that answers a page is asked once, last, and only about the trees no other store holds", async () => {
    const pages: string[][] = [];
    const single = {
      holdsDataOf: (one: ProbedTree) => Promise.resolve(one.rootExecutionId === "b"),
    };
    const paged = {
      holdsDataOf: () => Promise.reject(new Error("asked one tree at a time")),
      holdsDataOfEach: (trees: readonly ProbedTree[]) => {
        pages.push(trees.map(({ rootExecutionId }) => rootExecutionId));
        return Promise.resolve(trees.map(({ rootExecutionId }) => rootExecutionId === "c"));
      },
    };

    const answers = await heldTreesOf({ paged, single }, [tree("a"), tree("b"), tree("c")]);

    expect(answers).toEqual([false, true, true]);
    expect(pages).toEqual([["a", "c"]]);
  });

  it("a page's answer that is missing holds the tree", async () => {
    const short = { ...NOTHING, holdsDataOfEach: () => Promise.resolve([false]) };

    expect(await heldTreesOf({ short }, [tree("a"), tree("b")])).toEqual([false, true]);
  });

  it("the budget is read between candidates: one is decided at least, the ones behind it are not asked about", async () => {
    const asked: string[] = [];
    const slow = {
      holdsDataOf: ({ rootExecutionId }: ProbedTree) => {
        asked.push(rootExecutionId);
        return Promise.resolve(false);
      },
    };

    const answers = await heldTreesOf({ slow }, [tree("a"), tree("b")], () => true);

    expect(answers).toEqual([false]);
    expect(asked).toEqual(["a"]);
  });

  it("the local disk reads the folders of the trees' tenants alone, and finds a child's file", async () => {
    const directory = mkdtempSync(join(tmpdir(), "fence-gc-files-"));
    try {
      const files = new LocalDiskFileRepository({ kind: "local-disk", directory });
      await files.save(fileOf({ ownerId: "a/child" }));
      // a folder no asked tree names: reading it would fail
      await mkdir(join(directory, "unasked"));
      writeFileSync(join(directory, "unasked", "broken.json"), "no json");

      const answers = await files.holdsDataOfEach([
        { ...tree("a"), executionIds: ["a", "a/child"] },
        tree("b"),
        tree("a/child", "other"),
      ]);

      expect(answers).toEqual([true, false, false]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe.each([inMemoryProbeTarget(), sqliteErasureTarget()])(
  "#1689: a look of the fence GC ($name)",
  (target) => {
    it("R1: every tree of the page is marked before the page's one listing, and a budget that is over leaves the rest unmarked for the next look", () =>
      inWorld(target, async (world) => {
        const roots = await candidates(world, 5);
        const { leases } = world.world.stores;
        const goneOf = (executionId: string) =>
          leases.treeGoneOf({ tenantId: TENANT, executionId });
        const listings: unknown[][] = [];
        const listed = {
          ...NOTHING,
          holdsDataOfEach: async (trees: readonly ProbedTree[]) => {
            listings.push(await Promise.all(roots.map(goneOf)));
            return trees.map(() => false);
          },
        };
        const expiry = expiryOver(leases, { NOTHING, listed });

        const removed = await expiry.remove?.(world.clock.now(), () => true);

        expect(removed).toBe(1);
        expect(listings).toEqual([roots.map(() => TreeGone.Collecting)]);
        // the rows that were not asked about: their marks lifted, theirs is the next turn
        expect(await Promise.all(roots.slice(1).map(goneOf))).toEqual([
          undefined,
          undefined,
          undefined,
          undefined,
        ]);
        expect(await expiry.remove?.(world.clock.now(), () => false)).toBe(4);
        expect(listings).toHaveLength(2);
      }));

    it("R7: a held row in a page does not end the look: the pages behind it are collected while the budget lasts", () =>
      inWorld(target, async (world) => {
        const roots = await candidates(world, 250);
        const held = new Set([roots[0], roots[110], roots[220]]);
        const holding = {
          holdsDataOf: (one: ProbedTree) => Promise.resolve(held.has(one.rootExecutionId)),
        };
        const { remove, batch } = expiryOver(world.world.stores.leases, { holding });
        if (remove === undefined) throw new Error("the store collects");

        const look = await drained({ remove, batch }, world.clock.now(), {
          endsAt: 1,
          now: () => 0,
        });

        expect(look.removed).toBe(247);
      }));

    it("a page the stores hold whole ends the look, and the next one goes on behind it", () =>
      inWorld(target, async (world) => {
        const roots = await candidates(world, 201);
        const asked = new Set<string>();
        const holding = {
          holdsDataOf: (one: ProbedTree) => {
            asked.add(one.rootExecutionId);
            return Promise.resolve(one.rootExecutionId !== roots.at(-1));
          },
        };
        const { remove } = expiryOver(world.world.stores.leases, { holding });

        expect(await remove?.(world.clock.now(), () => false)).toBe(0);
        expect(asked.size).toBe(100);
        await remove?.(world.clock.now(), () => false);
        expect(await remove?.(world.clock.now(), () => false)).toBe(1);
      }));

    it("R4: of the trees kept for good a look of the lease sweep decides a bounded number, and the next goes on behind them", () =>
      inWorld(target, async (world) => {
        const { leases } = world.world.stores;
        for (let at = 0; at < 1001; at += 1)
          await emptyTree(leases, `kept-${String(at).padStart(4, "0")}`, "a-thread");
        await world.clock.advance(days(3));
        const asked: string[] = [];
        const { remove } = endedTreesExpiry({
          endedTrees: {
            leases,
            horizon: hours(24),
            isOwn: () => Promise.resolve(true),
            isEnded: ({ rootExecutionId }) => {
              asked.push(rootExecutionId);
              return Promise.resolve(false);
            },
          },
        });

        await remove?.(world.clock.now(), () => false);
        expect(asked).toHaveLength(1000);
        await remove?.(world.clock.now(), () => false);

        expect(asked).toHaveLength(1001);
        expect(new Set(asked).size).toBe(1001);
      }));
  },
);

it("#1689 R4: the lease sweep walks the leases by the index of their end — no scan, no sort", async () => {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  const { database } = connection;
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    applicationOn("a", "instance-1"),
  );
  await emptyTree(leases, "ended", "a-thread");
  await clock.advance(days(1));
  const prepare = database.prepare.bind(database);
  const walks: string[] = [];
  vi.spyOn(database, "prepare").mockImplementation((sql) => {
    if (/FROM execution_leases l[\s\S]*ORDER BY/u.test(sql)) walks.push(sql);
    return prepare(sql);
  });
  const keep = () => Promise.resolve(false);

  // the first page, and the page behind a kept tree: the second statement has the cursor in it
  await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, keep);
  await emptyTree(leases, "ended-2", "a-thread");
  await clock.advance(days(1));
  await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, keep, () => true);
  await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, keep, () => true);

  expect(new Set(walks).size).toBe(2);
  for (const sql of walks) {
    const parameters = (sql.match(/\?/gu) ?? []).map(() => 0);
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...parameters)
      .map((row) => String(row.detail));
    expect(plan.join("\n")).toContain("execution_leases_ended");
    expect(plan.filter((line) => /TEMP B-TREE|SCAN l$/u.test(line))).toEqual([]);
  }
});

it("#1689 R1: a retention look that hangs in a store holds up no recovery and no liveness; `stop` still waits for it", async () => {
  const clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  const looks: number[] = [];
  let free = (_removed: number): void => undefined;
  const removal = vi.fn(() => new Promise<number>((resolve) => (free = resolve)));
  const records = {
    findByStatus: () => {
      looks.push(clock.now().getTime());
      return Promise.resolve({ items: [] });
    },
  };
  const sweep = startRecoverySweep({
    records: records as never,
    workflows: new Map(),
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    signal: new AbortController().signal,
    clock,
    pauseRecordRetention: hours(24),
    pauses: new InMemoryPausedExecutionRepository(),
    expiries: [{ what: "slow rows", retention: 0, remove: removal }],
  });
  await vi.waitFor(() => {
    expect(removal).toHaveBeenCalledOnce();
  });

  for (const _look of [1, 2, 3]) {
    const before = looks.length;
    await clock.advance(30_000 as never);
    await vi.waitFor(() => {
      expect(looks.length).toBeGreaterThan(before);
    });
  }

  expect(sweep.lastSweptAt().getTime()).toBeGreaterThanOrEqual(clock.now().getTime() - 30_000);
  // one removal at a time: the looks behind it started no second one
  expect(removal).toHaveBeenCalledOnce();
  let isStopped = false;
  const stopping = sweep.stop().then(() => (isStopped = true));
  await new Promise((resolve) => setImmediate(resolve));
  expect(isStopped).toBe(false);
  free(0);
  await stopping;
});

describe.each([
  ["in-memory", inMemoryProbeTarget],
  ["SQLite", sqliteErasureTarget],
])("#1689 the pages of a look, %s", (_name, target) => {
  it("every page is a full one, so a held row at the head of the next page ends no look: all but the held go, by ten listings at most", () =>
    inWorld(target(), async (world) => {
      const roots = await candidates(world, 600);
      const held = new Set([roots[0], roots[100]]);
      const listings: number[] = [];
      const listed = {
        ...NOTHING,
        holdsDataOfEach: (trees: readonly ProbedTree[]) => {
          listings.push(trees.length);
          return Promise.resolve(trees.map(({ rootExecutionId }) => held.has(rootExecutionId)));
        },
      };
      const { remove, batch } = expiryOver(world.world.stores.leases, { listed });
      if (remove === undefined) throw new Error("the GC runs");

      const look = await drained({ remove, batch }, world.clock.now(), { endsAt: 1, now: () => 0 });

      expect(look).toEqual({ removed: 598, isCutShort: false });
      expect(listings).toEqual([100, 100, 100, 100, 100, 100]);
    }));
});

describe("#1689 a look the budget stopped", () => {
  const stoppedAfter = (asks: number) => {
    let now = 0;
    return { budget: { endsAt: asks, now: () => (now += 1) } };
  };

  it("is reported as cut short, also when the removal gave back less than a batch; one that read a budget still open is caught up", async () => {
    const remove = (_cutoff: Date, isOver?: () => boolean) => {
      isOver?.();
      return Promise.resolve(1);
    };

    const stopped = await drained({ remove, batch: 100 }, new Date(0), stoppedAfter(1).budget);
    const open = await drained({ remove, batch: 100 }, new Date(0), stoppedAfter(9).budget);

    expect(stopped).toEqual({ removed: 1, isCutShort: true });
    expect(open).toEqual({ removed: 1, isCutShort: false });
  });
});
