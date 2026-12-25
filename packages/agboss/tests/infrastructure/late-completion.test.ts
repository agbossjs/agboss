/**
 * #1689: the completion mark of a tree that is over. A file store shares no transaction with the lease store, so a mark can land
 * after the tree's erasure went by, and a mark keeps its owner's files from the orphan sweep. The framework's own mark looks at
 * the tree once it landed; one whose process died before that look keeps nothing either, once the sweep asked for its tree.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { STORE_CALL_BOUND } from "../../src/app/lease-fence.js";
import { StoreBounds } from "../../src/app/store-bounds.js";
import {
  fileExpiryOf,
  GONE_OWNERS_EVERY,
  ORPHAN_AFTER,
} from "../../src/application/file-expiry.js";
import {
  FileGoneLook,
  GONE_HASH_SPACE,
  ownerPositionOf,
} from "../../src/application/file-gone-look.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import type { Class } from "../../src/components/injection.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import type { FileOwner, FileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { SILENT_LOG, type FrameworkLog } from "../../src/infrastructure/logger.js";
import { isTreeGone, TreeGone } from "../../src/infrastructure/tree-gone.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { untrackedStore } from "../../src/testing/contracts/tracked-store.js";
import {
  collect,
  nothingHeld,
} from "../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import { fileOf } from "../../src/testing/contracts/file-contract-support.js";
import { emptyTree, TENANT } from "../../src/testing/contracts/tree-data-probe-world.js";
import { days, minutes } from "../../src/units/index.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";
import { PlainBucket } from "./s3/s3-bucket.js";
import { storeOn } from "./s3/s3-world.js";

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

const onDisk = (): FileRepository => {
  const directory = mkdtempSync(join(tmpdir(), "agboss-late-completion-"));
  folders.push(directory);
  return new LocalDiskFileRepository({ kind: "local-disk", directory });
};

const STORES: readonly (readonly [string, () => FileRepository])[] = [
  ["S3", () => storeOn(new PlainBucket().fetcher)],
  ["local disk", onDisk],
  ["memory", () => new InMemoryFileRepository(new InMemoryDatabase())],
];

const KEY = { tenantId: TENANT, fileId: "late.0" };
const LATE: FileOwner = { tenantId: TENANT, ownerId: "late" };

const target = inMemoryProbeTarget();
const leasesOf = ({ world }: Case) => world.stores.leases;
const erased = async (world: Case): Promise<void> => {
  await emptyTree(leasesOf(world), "late", "late-thread");
  await eraseDataIn(world.surface(), { tenantId: TENANT, threadId: "late-thread" });
};
/** The tree ended, its lease row swept; its fence row goes when `isHeld` says that no store holds anything of it. */
const collected = async (world: Case, isHeld: Parameters<typeof collect>[3]): Promise<number> => {
  await emptyTree(leasesOf(world), "late", "late-thread");
  await world.clock.advance(days(1));
  const now = world.clock.now();
  await leasesOf(world).deleteEndedTreeMetadataBefore(now, 10, () => Promise.resolve(true));
  return (await collect(leasesOf(world), now, 10, isHeld)).length;
};

const savedIn = (files: FileRepository, { clock }: Case) =>
  files.save(fileOf({ ...KEY, ownerId: "late", createdAt: clock.now() }));
const completionAt = ({ clock }: Case) => ({ ...LATE, workflow: "wf", completedAt: clock.now() });

/** The application's sweep, and how often it asked for a tree. */
function sweepOf(world: Case, files: FileRepository) {
  const isGone = vi.fn((owner: FileOwner) => isTreeGone(leasesOf(world), owner));
  const isLive = () => Promise.resolve(false);
  const { clock } = world;
  const sweep = fileExpiryOf({
    ...{ files, clock, isLive, isGone },
    ...{ workflows: [], options: ComponentOptions.none },
  });
  return { isGone, swept: async () => await sweep.remove?.(clock.now()) };
}

/** Whether the owner still has a mark: a file of it, old enough, is no orphan then. */
async function isMarked(files: FileRepository, world: Case): Promise<boolean> {
  await savedIn(files, world);
  const createdBefore = new Date(world.clock.now().getTime() + 1);
  return (await files.deleteOrphans({ createdBefore, isLive: () => Promise.resolve(false) })) === 0;
}

describe.each(STORES)("#1689: a completion marked after its tree was over (%s)", (_name, open) => {
  /** The file store as the application hands it out. */
  const applicationFiles = (world: Case, files: FileRepository): FileRepository => {
    const bounds = new StoreBounds(world.clock);
    bounds.decorate(leasesOf(world).constructor as Class, leasesOf(world));
    return bounds.decorate(files.constructor as Class, files) as FileRepository;
  };

  it("an erased tree's: the mark and the file it would have kept are gone at once", () =>
    inWorld(target, async (world) => {
      const files = open();
      await erased(world);
      await savedIn(files, world);

      await applicationFiles(world, files).markOwnerCompleted(completionAt(world));

      expect(await files.findMetadata(KEY)).toBeUndefined();
      expect(await isMarked(files, world)).toBe(false);
    }));

  it("a live tree's stays, with its files", () =>
    inWorld(target, async (world) => {
      const files = open();
      await emptyTree(leasesOf(world), "late", "late-thread");
      await savedIn(files, world);

      await applicationFiles(world, files).markOwnerCompleted(completionAt(world));

      expect(await files.findMetadata(KEY)).toBeDefined();
      expect(await isMarked(files, world)).toBe(true);
    }));

  it.each([
    ["erased", erased],
    ["collected", (world: Case) => collected(world, nothingHeld)],
  ])(
    "one whose process died before it looked, its tree %s: the sweep takes both once the file is old enough",
    (_how, over) =>
      inWorld(target, async (world) => {
        const files = open();
        await over(world);
        await savedIn(files, world);
        await files.markOwnerCompleted(completionAt(world));
        const { swept } = sweepOf(world, files);

        await world.clock.advance(ORPHAN_AFTER);
        expect(await swept()).toBe(0);
        await world.clock.advance(GONE_OWNERS_EVERY);
        expect(await swept()).toBe(1);

        expect(await files.findMetadata(KEY)).toBeUndefined();
        expect(await isMarked(files, world)).toBe(false);
      }),
  );

  it("a tree that ended and whose files are kept for good: they hold its fence row, and no sweep takes them", () =>
    inWorld(target, async (world) => {
      const files = open();
      await savedIn(files, world);
      await files.markOwnerCompleted(completionAt(world));
      const isHeld = async () => (await files.findMetadata(KEY)) !== undefined;
      expect(await collected(world, isHeld)).toBe(0);
      const { swept, isGone } = sweepOf(world, files);

      expect(await swept()).toBe(0);

      expect(isGone).toHaveBeenCalledTimes(1);
      expect(await files.findMetadata(KEY)).toBeDefined();
    }));

  it("a completed owner's tree is asked for once an hour, not at every sweep", () =>
    inWorld(target, async (world) => {
      const files = open();
      await emptyTree(leasesOf(world), "late", "late-thread");
      await savedIn(files, world);
      await files.markOwnerCompleted(completionAt(world));
      await world.clock.advance(minutes(31));
      const { swept, isGone } = sweepOf(world, files);

      await swept();
      await world.clock.advance(minutes(59));
      await swept();
      expect(isGone).toHaveBeenCalledTimes(1);
      await world.clock.advance(minutes(1));
      await swept();
      expect(isGone).toHaveBeenCalledTimes(2);
    }));
});

describe("#1689: bounded hourly isGone sweep, retries, bounds and guard edge cases", () => {
  const warnLog = () => {
    const warn = vi.fn();
    return { warn, log: { ...SILENT_LOG, warn } };
  };

  const makeSweep = (
    world: Case,
    files: FileRepository,
    isGone: (owner: FileOwner) => Promise<boolean>,
    log?: FrameworkLog,
  ) => {
    const { clock } = world;
    const sweep = fileExpiryOf({
      files,
      clock,
      workflows: [],
      options: ComponentOptions.none,
      isLive: () => Promise.resolve(false),
      isGone,
      log,
    });
    return () => sweep.remove?.(clock.now());
  };

  const addOwners = async (
    files: FileRepository,
    ownerIds: readonly string[],
    createdAt: Date,
  ): Promise<void> => {
    for (const ownerId of ownerIds) {
      await files.save(fileOf({ tenantId: TENANT, fileId: `${ownerId}.0`, ownerId, createdAt }));
      await files.markOwnerCompleted({
        tenantId: TENANT,
        ownerId,
        workflow: "wf",
        completedAt: createdAt,
      });
    }
  };

  const numbered = (prefix: string, start: number, count: number): string[] =>
    Array.from({ length: count }, (_, i) => `${prefix}-${String(start + i).padStart(3, "0")}`);

  /** Seeded PRNG (mulberry32) so property tests are deterministic and reproducible. */
  const prng = (seed: number) => {
    let state = seed >>> 0;
    return (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  const shuffled = <T>(items: readonly T[], rand: () => number): T[] => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      const left = copy[i];
      const right = copy[j];
      if (left !== undefined && right !== undefined) {
        copy[i] = right;
        copy[j] = left;
      }
    }
    return copy;
  };

  /** A store that bypasses `orphanOwnersOf` and calls `sweep.isGone` directly in a fresh shuffled order on every pass. */
  const unorderedStore = (
    owners: Set<string>,
    rand: () => number,
    onList?: () => void,
  ): FileRepository => {
    const store = new InMemoryFileRepository(new InMemoryDatabase());
    store.deleteOrphans = async (sweep) => {
      onList?.();
      for (const ownerId of shuffled([...owners], rand)) {
        await sweep.isGone?.({ tenantId: TENANT, ownerId });
      }
      return 0;
    };
    return store;
  };

  const PASS_BOUND = (n: number): number =>
    n <= 100 ? 1 : 2 * Math.ceil(n / 50) + Math.ceil(Math.log2(Math.max(2, n))) + 12;

  it("P2-1: direct unordered store with mixed/long IDs asks every owner in one round despite changing order", () =>
    inWorld(target, async (world) => {
      const rand = prng(42);
      const owners = new Set([
        ...numbered("a", 0, 120),
        "a".repeat(320),
        "z",
        "0",
        "~",
        ...numbered("m", 0, 120),
      ]);
      const files = unorderedStore(owners, rand);
      const seen = new Set<string>();
      const askedPerPass: number[] = [];
      let count = 0;
      const isGone = vi.fn(async (owner: FileOwner) => {
        count += 1;
        seen.add(owner.ownerId);
        return false;
      });
      const swept = makeSweep(world, files, isGone);

      const bound = PASS_BOUND(owners.size);
      for (let pass = 0; pass < bound; pass += 1) {
        count = 0;
        await swept();
        askedPerPass.push(count);
        expect(count).toBeLessThanOrEqual(100);
        if (count === 0 && pass > 0) break;
        await world.clock.advance(minutes(1));
      }

      expect(seen.size).toBe(owners.size);
      expect(askedPerPass.length).toBeLessThanOrEqual(bound + 1);
    }));

  const assertPropertyRound = (
    persistent: ReadonlySet<string>,
    alwaysFail: ReadonlySet<string>,
    seen: ReadonlySet<string>,
    size: number,
    roundPasses: number,
    bound: number,
    zeroAfterActive: boolean,
  ): void => {
    for (const id of persistent) if (!alwaysFail.has(id)) expect(seen.has(id)).toBe(true);
    expect(roundPasses).toBeLessThanOrEqual(bound + 2);
    if (size > 0 && size <= 100) expect(roundPasses).toBeLessThanOrEqual(2);
    if (size > 100) expect(zeroAfterActive).toBe(true);
  };

  const runPropertyRound = async (world: Case, size: number, seed: number): Promise<void> => {
    const persistent = new Set(numbered("stay", 0, size));
    const owners = new Set(persistent);
    // pick up to 2 owners that always fail (spread out so they don't hit 3-in-a-row)
    const alwaysFail = new Set<string>(
      [size >= 20 ? "stay-003" : "", size >= 150 ? "stay-107" : ""].filter(Boolean),
    );
    const seen = new Set<string>();
    let passCount = 0;
    let roundPasses = 0;
    let zeroAfterActive = false;
    const isGone = vi.fn(async (owner: FileOwner) => {
      passCount += 1;
      seen.add(owner.ownerId);
      if (alwaysFail.has(owner.ownerId)) throw new Error("owner failure");
      return false;
    });
    const swept = makeSweep(world, unorderedStore(owners, prng(seed)), isGone, warnLog().log);
    const bound = PASS_BOUND(size + 50);

    for (let pass = 0; pass < bound + 2; pass += 1) {
      passCount = 0;
      await swept();
      expect(passCount).toBeLessThanOrEqual(100);
      roundPasses += 1;
      if (size > 0) owners.add(`tmp-${String(pass)}`);
      if (pass > 0) owners.delete(`tmp-${String(pass - 1)}`);
      await world.clock.advance(minutes(1));
      if (roundPasses > 1 && passCount === 0 && size > 0) {
        zeroAfterActive = true;
        break;
      }
    }

    assertPropertyRound(persistent, alwaysFail, seen, size, roundPasses, bound, zeroAfterActive);
    await world.clock.advance(minutes(65));
  };

  it("P2-1: property test over random owner sets (0 to 2,000), changing order, churn, and failing owners", () =>
    inWorld(target, async (world) => {
      const sizes = [0, 1, 10, 50, 100, 101, 250, 500, 1000, 2000];
      for (const [idx, size] of sizes.entries()) {
        await runPropertyRound(world, size, 1000 + idx);
      }
    }));

  it("P2-1: slow non-failing store halves interval width when hitting the 10 s limit and still finishes the round", () =>
    inWorld(target, async (world) => {
      const rand = prng(7);
      const owners = new Set(numbered("s", 0, 20));
      const files = unorderedStore(owners, rand);
      const seen = new Set<string>();
      const askedPerPass: number[] = [];
      let passCalls = 0;
      const isGone = vi.fn(async (owner: FileOwner) => {
        passCalls += 1;
        seen.add(owner.ownerId);
        await world.clock.advance("4s");
        return false;
      });
      const swept = makeSweep(world, files, isGone);

      for (let pass = 0; pass < 30; pass += 1) {
        passCalls = 0;
        await swept();
        askedPerPass.push(passCalls);
        // 0s -> Q0 (4s) -> Q1 (8s) -> Q2 (12s >= 10s): never more than 3 calls per pass
        expect(passCalls).toBeLessThanOrEqual(3);
        if (seen.size === owners.size && passCalls === 0) break;
        await world.clock.advance(minutes(1));
      }

      expect(seen.size).toBe(owners.size);
    }));

  it("P2-1 / P3-1: one owner that always fails among 250 never blocks any other owner", () =>
    inWorld(target, async (world) => {
      const rand = prng(99);
      const owners = new Set(numbered("o", 0, 250));
      const badId = "o-042";
      const files = unorderedStore(owners, rand);
      const seen = new Set<string>();
      let count = 0;
      const isGone = vi.fn(async (owner: FileOwner) => {
        count += 1;
        seen.add(owner.ownerId);
        if (owner.ownerId === badId) throw new Error("permanent failure for one owner");
        return false;
      });
      const { warn, log } = warnLog();
      const swept = makeSweep(world, files, isGone, log);

      for (let pass = 0; pass < PASS_BOUND(250); pass += 1) {
        count = 0;
        await swept();
        expect(count).toBeLessThanOrEqual(100);
        await world.clock.advance(minutes(1));
      }

      expect(seen.size).toBe(250);
      expect(warn).toHaveBeenCalled();

      // Next round begins an hour after the first round began
      const afterRound = isGone.mock.calls.length;
      await world.clock.advance(minutes(10));
      await swept();
      expect(isGone.mock.calls.length).toBe(afterRound);

      await world.clock.advance(minutes(60));
      count = 0;
      await swept();
      expect(count).toBeGreaterThan(0);
    }));

  it("P2-1 / P3-1: stops after 3 failures in a row (warns once per pass), advances past that interval, and still removes uncompleted orphans", () =>
    inWorld(target, async (world) => {
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      await addOwners(files, numbered("d", 0, 250), world.clock.now());
      await files.save(
        fileOf({
          tenantId: TENANT,
          fileId: "orphan.0",
          ownerId: "orphan",
          createdAt: world.clock.now(),
        }),
      );
      await world.clock.advance(minutes(31));

      let down = false;
      let callsInPass = 0;
      let totalInPass = 0;
      const isGone = vi.fn(async () => {
        totalInPass += 1;
        callsInPass += 1;
        if (down) throw new Error("lease store down");
        if (callsInPass === 2) down = true;
        return false;
      });
      const { warn, log } = warnLog();
      const swept = makeSweep(world, files, isGone, log);

      // 2 succeed + 3 fail in a row -> stop at 5, warn once, orphan still removed
      expect(await swept()).toBe(1);
      expect(totalInPass).toBe(5);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(await files.findMetadata({ tenantId: TENANT, fileId: "orphan.0" })).toBeUndefined();

      // Store still down: only 3 calls, 1 warning
      totalInPass = 0;
      await world.clock.advance(minutes(1));
      await swept();
      expect(totalInPass).toBe(0); // width was 2^48, so `from` moved past 2^48 -> round ended!

      // Next round (an hour after round 1 began) tries again
      down = false;
      await world.clock.advance(minutes(59));
      totalInPass = 0;
      await swept();
      expect(totalInPass).toBeGreaterThan(0);
    }));

  it("P2-1: starts the 10 s limit at the first asked owner, not at the start of listing", () =>
    inWorld(target, async (world) => {
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      files.deleteOrphans = async (sweep) => {
        // listing itself takes 12 s before the first owner is reached
        await world.clock.advance("12s");
        await sweep.isGone?.({ tenantId: TENANT, ownerId: "first" });
        await sweep.isGone?.({ tenantId: TENANT, ownerId: "second" });
        return 0;
      };
      const asked: string[] = [];
      const isGone = vi.fn(async (owner: FileOwner) => {
        asked.push(owner.ownerId);
        // first owner takes 11 s so the second must be stopped by the 10 s limit
        await world.clock.advance("11s");
        return false;
      });
      const swept = makeSweep(world, files, isGone);

      await swept();

      expect(asked).toEqual(["first"]);
    }));

  it("P2-1: advances from by 1 when width is 1 and the pass still hits the limit", () =>
    inWorld(target, async (world) => {
      const salt = "fixed-width-1";
      const colliding: FileOwner = { tenantId: TENANT, ownerId: "colliding" };
      const pos = ownerPositionOf(colliding, salt);
      let asked = 0;
      const look = new FileGoneLook(
        async () => {
          asked += 1;
          await world.clock.advance("12s");
          return false;
        },
        world.clock,
        undefined,
        { salt: () => salt, from: pos, width: 1 },
      );

      // Pass 1 sits at [pos, pos + 1) with width 1 and hits the 10 s limit on the second colliding entry
      const first = look.begin(world.clock.now());
      expect(first).toBeDefined();
      await first?.isGone(colliding);
      await first?.isGone(colliding);
      first?.end(true, world.clock.now());
      expect(asked).toBe(1);

      // Pass 2 must have advanced `from` to pos + 1, so `colliding` is not asked again
      await world.clock.advance(minutes(1));
      const second = look.begin(world.clock.now());
      await second?.isGone(colliding);
      await second?.isGone(colliding);
      second?.end(true, world.clock.now());
      expect(asked).toBe(1);
    }));

  it("P2-1: draws a new salt each round so three failing owners do not permanently hide healthy ones", () =>
    inWorld(target, async (world) => {
      // Pick 3 owners whose unsalted positions all land in the first quarter [0, 2^46)
      const bad: string[] = [];
      for (let n = 0; bad.length < 3; n += 1) {
        const ownerId = `bad-${String(n)}`;
        if (ownerPositionOf({ tenantId: TENANT, ownerId }) < GONE_HASH_SPACE / 4) bad.push(ownerId);
      }
      const failing = new Set(bad);
      const healthy = numbered("ok", 0, 250);
      let failActive = false;
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      files.deleteOrphans = async (sweep) => {
        const list = failActive ? [...failing, ...healthy] : healthy;
        for (const ownerId of list) {
          await sweep.isGone?.({ tenantId: TENANT, ownerId });
        }
        return 0;
      };
      const seenHealthy = new Set<string>();
      const isGone = vi.fn(async (owner: FileOwner) => {
        if (failActive && failing.has(owner.ownerId)) throw new Error("owner always fails");
        if (failActive) seenHealthy.add(owner.ownerId);
        return false;
      });
      let saltIndex = 0;
      const sweep = fileExpiryOf({
        files,
        clock: world.clock,
        workflows: [],
        options: ComponentOptions.none,
        isLive: () => Promise.resolve(false),
        isGone,
        log: warnLog().log,
        salt: () => `salt-${String(saltIndex++)}`,
      });
      const swept = () => sweep.remove?.(world.clock.now());

      // Round 0 learns width <= 2^46 from the 250 healthy owners (100/pass)
      for (let pass = 0; pass < 10; pass += 1) {
        await swept();
        await world.clock.advance(minutes(1));
      }
      await world.clock.advance(minutes(60));

      // Now the 3 failing owners sit in front of all 250 healthy ones on every pass
      failActive = true;
      for (let round = 0; round < 10; round += 1) {
        for (let pass = 0; pass < 12; pass += 1) {
          await swept();
          await world.clock.advance(minutes(1));
        }
        await world.clock.advance(minutes(60));
      }

      for (const id of healthy) expect(seenHealthy.has(id)).toBe(true);
    }));

  it("P2-2: clamps the next round to at most one hour after now when the clock jumps back a day", () =>
    inWorld(target, async (world) => {
      let nowMs = world.clock.now().getTime();
      const clock = { now: () => new Date(nowMs) };
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      await addOwners(files, ["single"], new Date(nowMs - minutes(48 * 60)));
      nowMs += minutes(31);

      const isGone = vi.fn(async () => false);
      const sweep = fileExpiryOf({
        files,
        clock,
        workflows: [],
        options: ComponentOptions.none,
        isLive: () => Promise.resolve(false),
        isGone,
      });
      const swept = () => sweep.remove?.(clock.now());

      await swept();
      expect(isGone).toHaveBeenCalledTimes(1);

      // clock jumps back one day
      nowMs -= minutes(24 * 60);
      await swept();
      expect(isGone).toHaveBeenCalledTimes(1);

      nowMs += minutes(59);
      await swept();
      expect(isGone).toHaveBeenCalledTimes(1);

      nowMs += minutes(1);
      await swept();
      expect(isGone).toHaveBeenCalledTimes(2);
    }));

  it("P2-2: does not advance the hourly timer when deleteOrphans throws", () =>
    inWorld(target, async (world) => {
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      await erased(world);
      await savedIn(files, world);
      await files.markOwnerCompleted(completionAt(world));
      await world.clock.advance(minutes(31));

      const orig = files.deleteOrphans.bind(files);
      let shouldThrow = true;
      files.deleteOrphans = (sweep) => {
        if (shouldThrow) return Promise.reject(new Error("bucket list failed"));
        return orig(sweep);
      };
      const isGone = vi.fn((owner: FileOwner) => isTreeGone(leasesOf(world), owner));
      const swept = makeSweep(world, files, isGone);

      await expect(swept()).rejects.toThrow("bucket list failed");

      shouldThrow = false;
      await world.clock.advance(minutes(1));
      expect(await swept()).toBe(1);
      expect(await files.findMetadata(KEY)).toBeUndefined();
    }));

  it("P2-3: guardedCompletion and guardedSave time out at STORE_CALL_BOUND instead of LONG_CALL_BOUND", () =>
    inWorld(target, async (world) => {
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      const leases = untrackedStore(leasesOf(world));
      const origTreeGoneOf = leases.treeGoneOf.bind(leases);
      leases.treeGoneOf = () => new Promise<never>(() => undefined);
      try {
        const bounds = new StoreBounds(world.clock);
        bounds.decorate(leases.constructor as Class, leases);
        const appFiles = bounds.decorate(files.constructor as Class, files) as FileRepository;

        let completionSettled = false;
        const completion = appFiles.markOwnerCompleted(completionAt(world));
        completion.then(
          () => {
            completionSettled = true;
          },
          () => {
            completionSettled = true;
          },
        );
        await world.clock.advance(STORE_CALL_BOUND);
        expect(completionSettled).toBe(true);
        await expect(completion).rejects.toBeInstanceOf(StoreError.CallTimeout);

        let saveSettled = false;
        const save = appFiles.save(
          fileOf({ ...KEY, ownerId: "late", createdAt: world.clock.now() }),
        );
        save.then(
          () => {
            saveSettled = true;
          },
          () => {
            saveSettled = true;
          },
        );
        await world.clock.advance(STORE_CALL_BOUND);
        expect(saveSettled).toBe(true);
        await expect(save).rejects.toBeInstanceOf(StoreError.CallTimeout);
      } finally {
        leases.treeGoneOf = origTreeGoneOf;
      }
    }));

  it("P3-4: guardedCompletion keeps mark and file when treeGoneOf returns Collecting", () =>
    inWorld(target, async (world) => {
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      const leases = leasesOf(world);
      const origTreeGoneOf = leases.treeGoneOf.bind(leases);
      leases.treeGoneOf = () => Promise.resolve(TreeGone.Collecting);
      try {
        await savedIn(files, world);
        const bounds = new StoreBounds(world.clock);
        bounds.decorate(leases.constructor as Class, leases);
        const appFiles = bounds.decorate(files.constructor as Class, files) as FileRepository;

        await appFiles.markOwnerCompleted(completionAt(world));

        expect(await files.findMetadata(KEY)).toBeDefined();
        expect(await isMarked(files, world)).toBe(true);
      } finally {
        leases.treeGoneOf = origTreeGoneOf;
      }
    }));

  it("P3-4: guardedCompletion rejects when treeGoneOf rejects, leaving the mark for the sweep", () =>
    inWorld(target, async (world) => {
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      const leases = leasesOf(world);
      const origTreeGoneOf = leases.treeGoneOf.bind(leases);
      leases.treeGoneOf = () => Promise.reject(new Error("lease store unavailable"));
      try {
        await savedIn(files, world);
        const bounds = new StoreBounds(world.clock);
        bounds.decorate(leases.constructor as Class, leases);
        const appFiles = bounds.decorate(files.constructor as Class, files) as FileRepository;

        await expect(appFiles.markOwnerCompleted(completionAt(world))).rejects.toThrow(
          "lease store unavailable",
        );
        expect(await files.findMetadata(KEY)).toBeDefined();
        expect(await isMarked(files, world)).toBe(true);
      } finally {
        leases.treeGoneOf = origTreeGoneOf;
      }
    }));

  it("P3-4: concurrent markOwnerCompleted and save on two instances against an erased tree leave nothing", () =>
    inWorld(target, async (world) => {
      const files = new InMemoryFileRepository(new InMemoryDatabase());
      await erased(world);
      const makeInstance = () => {
        const bounds = new StoreBounds(world.clock);
        bounds.decorate(leasesOf(world).constructor as Class, leasesOf(world));
        return bounds.decorate(files.constructor as Class, files) as FileRepository;
      };
      const first = makeInstance();
      const second = makeInstance();

      const results = await Promise.allSettled([
        first.save(fileOf({ ...KEY, ownerId: "late", createdAt: world.clock.now() })),
        second.markOwnerCompleted(completionAt(world)),
      ]);

      expect(results[0].status).toBe("rejected");
      expect(await files.findMetadata(KEY)).toBeUndefined();
      expect(await isMarked(files, world)).toBe(false);
    }));

  it("P3-3: LocalDiskFileRepository.deleteOrphans removes multiple orphans and counts their files accurately", async () => {
    const files = onDisk();
    const now = new Date("2026-01-05T09:00:00.000Z");
    await files.save(fileOf({ tenantId: TENANT, fileId: "o1.0", ownerId: "o1", createdAt: now }));
    await files.save(fileOf({ tenantId: TENANT, fileId: "o1.1", ownerId: "o1", createdAt: now }));
    await files.save(fileOf({ tenantId: TENANT, fileId: "o2.0", ownerId: "o2", createdAt: now }));
    await files.save(
      fileOf({ tenantId: TENANT, fileId: "keep.0", ownerId: "keep", createdAt: now }),
    );
    await files.markOwnerCompleted({
      tenantId: TENANT,
      ownerId: "keep",
      workflow: "wf",
      completedAt: now,
    });

    const removed = await files.deleteOrphans({
      createdBefore: new Date(now.getTime() + 1000),
      isLive: () => Promise.resolve(false),
    });

    expect(removed).toBe(3);
    expect(await files.findMetadata({ tenantId: TENANT, fileId: "keep.0" })).toBeDefined();
  });
});
